// Runtime registry of imported custom-part packages (PartPackage) keyed by package id. The scene schema
// is closed at compile time (PartType union, PART_DEFS), but custom parts are dynamic: loaded from disk
// or embedded in a scene. The single synthetic `custom` part type defers to this registry to resolve a
// part's packageId → its geometry/behavior/param-schema, so the catalog, inspector, sim builder and
// render factory all stay schema-driven against whatever packages are currently loaded.
//
// The editor owns the default registry. Headless sessions switch to the
// library of the revision they run for the duration of a synchronous call.

import type { PartPackage } from './partPackage'

function registry() {
  return {
    packages: new Map<string, PartPackage>(),
    // Local definitions take precedence over embedded snapshots during reload.
    authoritativeIds: new Set<string>(),
    revById: new Map<string, number>(),
    listeners: new Set<Listener>(),
    revision: 0,
  }
}
let active = registry()
// Revisions enter geometry memo keys and part signatures. Two libraries
// can register different definitions of one ID, so they share a counter.
let revCounter = 0
type Listener = (id: string, pkg: PartPackage | undefined, previous: PartPackage | undefined) => void

// Content equality with a per-field reference shortcut: replace-flows built by spreading the previous
// package (transient author-mode edits) keep most field references, so only the genuinely edited field
// is JSON-compared. A base64 asset list compares by reference, not by serializing megabytes. The record of where
// a project's copy came from (`origin`) is not the part: a project's untouched copy of a built-in is the built-in, and
// registering it over the app's must rebuild nothing.
export function packagesEqual(a: PartPackage, b: PartPackage): boolean {
  if (a === b) return true
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  keys.delete('origin')
  for (const k of keys) {
    const av = (a as unknown as Record<string, unknown>)[k]
    const bv = (b as unknown as Record<string, unknown>)[k]
    if (av === bv) continue
    if (JSON.stringify(av) !== JSON.stringify(bv)) return false
  }
  return true
}

/** Register (or replace) a package. `authoritative` marks the id's LOCAL copy as the live one, so a scene's
 *  embedded snapshot of it won't overwrite it on load (set it for bundled examples + the user's library;
 *  leave it off for foreign scene-embedded packages).
 *
 *  A replace whose content is identical to the registered package is a no-op (no rev bump, no notify, the
 *  existing object is kept) and returns false. The dev-HMR sweep rebuilds every bundled part on any one-file save;
 *  this keeps it from fanning out into a whole-catalog refresh + running-sim rebuild, since only the genuinely
 *  changed package notifies. Returns true when the package was added or changed. */
/** Whether `id` is a package this build ships and keeps authoritative: a scene's embedded copy of it is a snapshot
 *  of some earlier build's, and is never what runs ({@link registerScenePackages}). */
export function isAuthoritativePackage(id: string): boolean {
  return active.authoritativeIds.has(id)
}

export function registerPackage(pkg: PartPackage, authoritative = false): boolean {
  const { packages, authoritativeIds, revById, listeners } = active
  if (authoritative) authoritativeIds.add(pkg.id)
  const prev = packages.get(pkg.id)
  if (prev && packagesEqual(prev, pkg)) return false
  packages.set(pkg.id, pkg)
  active.revision = ++revCounter
  revById.set(pkg.id, active.revision)
  for (const l of listeners) l(pkg.id, pkg, prev)
  return true
}

/** The package's registration revision - bumped on every content-changing register, 0 if never registered.
 *  Folded into the sim's partSignature so a reloaded package rebuilds via the ordinary reconcile. */
export function packageRev(id: string): number {
  return active.revById.get(id) ?? 0
}

/** Derived-scene caches include this revision so replacing a package
 * invalidates the cached result even if every part reference is unchanged. */
export function registryRevision(): number {
  return active.revision
}

export function getPackage(id: string): PartPackage | undefined {
  return active.packages.get(id)
}

export function hasPackage(id: string): boolean {
  return active.packages.has(id)
}

export function listPackages(): PartPackage[] {
  return [...active.packages.values()]
}

/** Remove a package. Notifies subscribers with `undefined` so they can drop dependent instances.
 *  Also clears the id's authoritative status: with no local copy left there's nothing for it to protect,
 *  and keeping it would make {@link registerScenePackages} skip a scene's embedded snapshot of the id -
 *  stranding that scene's placed instances instead of letting the snapshot keep them self-contained. */
export function unregisterPackage(id: string): boolean {
  const { packages, authoritativeIds, revById, listeners } = active
  const previous = packages.get(id)
  const had = packages.delete(id)
  revById.delete(id)
  authoritativeIds.delete(id)
  if (had) {
    active.revision = ++revCounter
    for (const l of listeners) l(id, undefined, previous)
  }
  return had
}

/** Drop all packages (e.g. when switching scenes). Silent - no per-id notifications. */
export function clearPackages(): void {
  const { packages, authoritativeIds, revById } = active
  if (packages.size > 0) active.revision = ++revCounter
  packages.clear()
  authoritativeIds.clear()
  revById.clear() // revCounter keeps counting - a re-registered id gets a fresh, never-repeated rev
}

/** Subscribe to register/replace/unregister events. Returns an unsubscribe fn. */
export function onPackagesChanged(listener: Listener): () => void {
  const { listeners } = active
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Register every package a scene embeds (idempotent replace). Call on scene load. Skips ids whose local copy
 *  is {@link registerPackage|authoritative} (bundled / user library) so a regenerated or edited part isn't
 *  overwritten by the scene's stale embedded snapshot - you see your changes on reload without clearing storage.
 *  A genuinely foreign embedded package (an id you don't have locally) still registers, so a shared scene with
 *  third-party parts stays self-contained. */
export function registerScenePackages(pkgs: PartPackage[] | undefined): void {
  if (!pkgs) return
  for (const pkg of pkgs) if (!active.authoritativeIds.has(pkg.id)) registerPackage(pkg)
}

/** Register only a scene's embedded packages whose id is not already known: an id introduced after this
 *  registry was populated, e.g. a part dragged into a running sim whose worker started before that package
 *  existed. Unlike {@link registerScenePackages} it never replaces an already-registered package, so an
 *  ordinary live-edit stream (which carries stale embedded snapshots per drag frame) can't regress a package
 *  hot-reloaded earlier this run. Without it, the sim's addSdkPart can't resolve the new package and silently
 *  skips the body. A dragged-in cargo box then never builds and renders invisible (its scene stub is hidden,
 *  the instanced batch is its only draw). */
export function registerNewScenePackages(pkgs: PartPackage[] | undefined): void {
  if (!pkgs) return
  for (const pkg of pkgs) if (!active.packages.has(pkg.id)) registerPackage(pkg)
}

// The app's own built-in parts, by id: what a project names without keeping a copy (project format 3 keeps each
// definition once: the project holds its own parts, and a built-in is the app's). Kept apart from the
// registry's authoritative set, which also holds the open project's parts: a project is read against the app it
// is opened in, so "is this a built-in?" must not depend on which project was open before. Filled by the host that
// ships the parts - the editor's bundle (bundledExamples.ts), a CLI from examples/parts (scripts/lib/builtIns.mjs).
const builtIns = new Map<string, PartPackage>()
let scopes = new WeakMap<readonly PartPackage[], ReturnType<typeof registry>>()

/** The project's own definitions override the catalog, including products
 * spawned by id. Never inherit the open editor's library. Await any module
 * loads before entering this scope. A changed scope is never cached again. */
export function withProjectPackages<T>(project: { packages?: readonly PartPackage[] }, run: () => T): T {
  const library = project.packages
  const previous = active
  const cached = library && scopes.get(library)
  active = cached ?? registry()
  let revision = active.revision
  try {
    if (!cached) {
      for (const pkg of builtIns.values()) registerPackage(pkg, true)
      for (const pkg of library ?? []) registerPackage(pkg, true)
      revision = active.revision
      if (library && Object.isFrozen(library)) scopes.set(library, active)
    }
    return run()
  } finally {
    if (library && active.revision !== revision) scopes.delete(library)
    active = previous
  }
}

/** Declare this app's built-in parts (replacing the last set). Registers nothing: that stays the host's to do. */
export function setBuiltInPackages(pkgs: readonly PartPackage[]): void {
  scopes = new WeakMap()
  builtIns.clear()
  for (const pkg of pkgs) builtIns.set(pkg.id, pkg)
}

/** Has this host declared its built-in parts at all? Until it has, nothing can be called a built-in or not. */
export function hasBuiltInPackages(): boolean {
  return builtIns.size > 0
}

/** The app's built-in part of this id, or undefined (not a built-in, or no built-ins declared by this host). */
export function builtInPackage(id: string): PartPackage | undefined {
  return builtIns.get(id)
}

let probeCount = 0

/**
 * Run `fn` with a copy of `pkg` registered under an id of its own, then remove it. For a check that must read a draft
 * through the registry (a footprint, a bed) without the draft being the part the scene runs: no subscriber is told
 * and the registry revision does not move, so the view, a run and the derived-scene caches are left alone. The id is
 * never used twice, so nothing cached under it is read again.
 */
export function withProbePackage<T>(pkg: PartPackage, fn: (probe: PartPackage) => T): T {
  const { packages } = active
  const probe: PartPackage = { ...pkg, id: `__probe.${++probeCount}` }
  packages.set(probe.id, probe)
  try {
    return fn(probe)
  } finally {
    packages.delete(probe.id)
  }
}
