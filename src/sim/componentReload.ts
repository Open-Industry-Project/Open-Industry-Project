import { bedOf } from '../core/parts/partGeometry'
import { rigSurface } from '../core/geometry/rigSurface'
import { sameInstruction } from '../core/parts/componentDefinition'
import { isOipScript } from '../core/parts/oipSource'
import { isCargoPackage, rigJointsJson, type PartPackage, type RigLink, type RigSurfaceShape } from '../core/parts/partPackage'
import { PackageReload, planPackageReload } from '../core/parts/partReload'
import { getPackage } from '../core/parts/partRegistry'
import { resolvePartParams } from '../core/parts/partScript'
import { Reload, reloadPlan } from '../core/parts/reloadKernel'
import { partRootQuat } from '../core/rig/partRoot'
import { posableArraysJson, type RigParams } from '../core/rig/rigPose'
import type { PartInstance } from '../core/types'
import type { BehaviorBus } from './behaviorBus'
import { compileDevice } from './deviceCompiler'
import * as behavior from './embeddedBehavior'
import { compatibleOutputs, type ComponentCopies } from './componentMigration'
import { partPackageRev, partSignature, type PartGroup } from './worldTypes'

// A visual link still contributes to the footprint. Compare both the default
// and every placed size before retaining contacts on a new mesh.
function sameSurfaceBounds(a: RigSurfaceShape, b: RigSurfaceShape, groups: Iterable<PartGroup>) {
  function matches(params: RigParams) {
    const before = rigSurface(a, params), after = rigSurface(b, params)
    return sameInstruction(before.min, after.min) && sameInstruction(before.max, after.max)
  }
  try {
    if (!matches({})) return false
    for (const group of groups) {
      const rig = group.rigs?.[0]
      if (!rig || !matches(rig.params)) return false
    }
    return true
  } catch { return false }
}

const enum Changed { Finish = 1, Shape = 2, Other = 4 }
const enum Role { Script = 1, Surfaces = 2, NoCollision = 4, Device = 8, Parent = 16, Joint = 32 }

function changedFields(a: RigLink, b: RigLink) {
  if (a === b) return 0
  let changed = 0
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof RigLink>) {
    if (sameInstruction(a[key], b[key]) && Object.hasOwn(a, key) === Object.hasOwn(b, key)) continue
    if (key === 'color' || key === 'roughness' || key === 'metalness') changed |= Changed.Finish
    else if (key === 'shape') changed |= Changed.Shape
    else changed |= Changed.Other
  }
  return changed
}

function retainBodies(before: PartPackage, after: PartPackage, groups: Iterable<PartGroup>) {
  const plan = planPackageReload(before, after)
  if (plan & PackageReload.Bodies) return true
  if (!(plan & PackageReload.CheckLinks) || before.geometry.kind !== 'rig' || after.geometry.kind !== 'rig') return false

  const { links, ...rig } = before.geometry
  const { links: next, ...nextRig } = after.geometry
  const changes = [+(links.length === next.length && sameInstruction(rig, nextRig))]
  for (let i = 0; i < links.length && changes[0]; i++) {
    const link = links[i]!, other = next[i]!
    const fields = changedFields(link, other)
    if (!fields) continue
    let roles = 0, bounds = false
    if (fields & Changed.Shape && link.shape.kind === 'surface' && other.shape.kind === 'surface') {
      roles = Role.Surfaces
      if (before.scriptLinks?.includes(link.name)) roles |= Role.Script
      if (link.collision === 'none') roles |= Role.NoCollision
      if (link.beam || link.camera || link.zone || link.conveys || link.grip || link.magazine ||
          link.lamps || link.loadCell || link.array?.posable) roles |= Role.Device
      if (links.some(l => l.parent === link.name)) roles |= Role.Parent
      if (rig.joints.some(j => j.link === link.name)) roles |= Role.Joint
      bounds = sameSurfaceBounds(link.shape, other.shape, groups)
    }
    changes.push(fields, roles, +bounds)
  }
  return reloadPlan(Reload.Links, new Float64Array(changes)) === 1
}

/** Keep the index in step with body ownership so a package save visits only
 * its placements. Rebuilding bodies can change their order in the solver. */
export class PackagePlacements {
  private readonly groups = new Map<string, Set<PartGroup>>()
  layoutChanged = false

  add(group: PartGroup): void {
    const part = group.sigPart
    if (part?.type !== 'part') return
    let set = this.groups.get(part.packageId)
    if (!set) this.groups.set(part.packageId, set = new Set())
    set.add(group)
  }

  remove(group: PartGroup): void {
    const part = group.sigPart
    if (part?.type !== 'part') return
    const set = this.groups.get(part.packageId)
    if (set?.delete(group) && !set.size) this.groups.delete(part.packageId)
  }

  clear(): void { this.groups.clear() }

  reload(bus: BehaviorBus, before: PartPackage | undefined, pkg: PartPackage): boolean {
    const groups = this.groups.get(pkg.id)
    if (!groups) return true
    if (!before || !retainBodies(before, pkg, groups)) return false
    const copies: ComponentCopies = { byParams: new Map() }
    for (const group of groups) {
      const part = group.sigPart!
      const key = group.sigKey!
      const rev = partPackageRev(part)
      if (group.sigRev === rev) continue
      if (!reloadComponentPart(bus, group, part, key, copies)) return false
      group.signature = partSignature(part, key)
      group.sigRev = rev
    }
    return true
  }
}

const enum Replacement { Rebuild, Compiled, Passive }

/** Check the proposed replacement before creating a new handle. Only the
 * resolved differences go to Rust. The old handle owns its state until commit. */
export function reloadComponentPart(bus: BehaviorBus, group: PartGroup, part: PartInstance, key: string, copies?: ComponentCopies): boolean {
  const old = group.sigPart
  if (old?.type !== 'part' || part.type !== 'part' || group.behaviors?.length !== 1) return false
  const pkg = getPackage(part.packageId)
  if (!pkg) return false
  const rig = group.rigs?.[0]
  const rec = group.behaviors[0]!
  const prior = behavior.compiledComponents(rec.handle)
  const geo = pkg.geometry
  const walls = geo.kind === 'drawn' && geo.conveys && bedOf(part)?.guardWalls
  const data = [
    +(old.packageId === part.packageId), +(group.sigKey === key), +sameInstruction(old.position, part.position),
    +sameInstruction(partRootQuat(old), partRootQuat(part)), +!!rec.copyDecks, +!!pkg.unit, +isCargoPackage(pkg),
    +!!prior, +behavior.passivePart(rec.handle), +!!(rig && isOipScript(rig.pkg.behavior) && isOipScript(pkg.behavior)),
    geo.kind === 'rig' ? 1 : geo.kind === 'drawn' && geo.conveys ? 2 : 0,
    group.rigs?.length ?? 0, +(rig?.rec === rec), +(group.sigRev === partPackageRev(part)),
    walls === 'belt' ? 1 : walls === 'curve' ? 2 : walls === 'sweep' ? 3 : walls === 'none' ? 4 : 0,
  ]
  const params = resolvePartParams(pkg.params, part.params)
  const previous = old === part ? params : resolvePartParams(pkg.params, old.params)
  let geometry: string | undefined
  if (previous !== params) for (const name of new Set([...Object.keys(previous), ...Object.keys(params)])) {
    if (sameInstruction(params[name], previous[name])) continue
    geometry ??= JSON.stringify(geo)
    const kind = pkg.params[name]?.type
    data.push(kind === 'tag' ? 1 : kind === 'number' ? 2 : 0, name === 'accelTime' ? 1 : name === 'decelTime' ? 2 : 0,
      +geometry.includes(JSON.stringify(name)))
  }
  const replacement = reloadPlan(Reload.Placement, new Float64Array(data))
  if (replacement === Replacement.Rebuild) return false
  // Package edits check the rig once for every placement. A scene update may
  // carry the same change alongside a parameter edit.
  if (!copies && rig && pkg !== rig.pkg && !retainBodies(rig.pkg, pkg, [group])) return false

  const geometryDef = geo.kind === 'rig' ? geo : undefined
  const handle = behavior.create(pkg.behavior, JSON.stringify(part.params),
    geometryDef && rigJointsJson(geometryDef), geometryDef && posableArraysJson(geometryDef), geometryDef, bus.mode, compileDevice, copies)
  if (!handle) return false
  const next = behavior.compiledComponents(handle)
  const compatible = replacement === Replacement.Compiled
    ? prior && next && compatibleOutputs(prior, next)
    : replacement === Replacement.Passive && behavior.passivePart(handle)
  if (!compatible) {
    behavior.destroy(handle)
    return false
  }
  bus.replaceHandle(rec, handle)
  if (rig) {
    rig.pkg = pkg
    rig.params = params as RigParams
  }
  return true
}
