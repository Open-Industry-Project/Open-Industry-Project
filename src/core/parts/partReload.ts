import { isOipScript } from './oipSource'
import { isCargoPackage, type PartPackage } from './partPackage'
import { packagesEqual } from './partRegistry'
import { compilePartScript, instantiatePartScript } from './partScript'
import { Reload, reloadPlan } from './reloadKernel'

/** Re-baking a script can change ports, parameter defaults or other inputs to the scene. */
export function scriptOnlyChange(before: PartPackage, after: PartPackage): boolean {
  // The SDK stamp includes the script fingerprint.
  return before.behavior !== after.behavior && packagesEqual({ ...before, behavior: after.behavior, sdk: after.sdk }, after)
}

// A draw block can only see its parameters, constants and the resolved grid.
function geometryKey(source: string): string | undefined {
  const { def } = instantiatePartScript(source)
  try {
    if (!def || def.robot) return
    return def.geometry ? compilePartScript(source).drawKey : ''
  } catch {
    return undefined
  }
}

export const enum PackageReload {
  Template = 1,
  Bodies = 2,
  CheckLinks = 4,
}

/** Compare host-owned data here so assets and programs never cross into the
 * planner. A draw block has a stable key. An SDK callback can depend on code
 * outside its geometry function, so it has no key. */
export function planPackageReload(before: PartPackage, after: PartPackage): number {
  const source = before.behavior !== after.behavior
  const metadata = packagesEqual({ ...before, behavior: after.behavior, sdk: after.sdk, geometry: after.geometry }, after)
  const rigs = before.geometry.kind === 'rig' && after.geometry.kind === 'rig'
  const scripts = isOipScript(before.behavior) && isOipScript(after.behavior)
  const geometry = before.geometry === after.geometry || JSON.stringify(before.geometry) === JSON.stringify(after.geometry)
  let sameMesh = false, sameDrawing = true
  if (source && metadata && rigs) {
    if (scripts) sameDrawing = compilePartScript(before.behavior).drawing === compilePartScript(after.behavior).drawing
    if (geometry) {
      const key = geometryKey(before.behavior)
      sameMesh = key !== undefined && key === geometryKey(after.behavior)
    }
  }
  return reloadPlan(Reload.Package, new Float64Array([
    +source, +metadata, +rigs, +isCargoPackage(after), +!!after.unit, +scripts, +sameMesh, +sameDrawing, +geometry,
  ]))
}

export function behaviorOnlyChange(before: PartPackage, after: PartPackage): boolean {
  return !!(planPackageReload(before, after) & PackageReload.Template)
}
