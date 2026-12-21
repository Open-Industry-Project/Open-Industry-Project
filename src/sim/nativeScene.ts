import { canonicalJson } from '../core/librarySignature'
import { sha256Hex } from '../core/sha256'
import type { SceneJSON } from '../core/types'
import { partDisplayNames } from '../core/parts/partDisplayName'
import type { PartPackage } from '../core/parts/partPackage'
import { isOipScript } from '../core/parts/oipSource'
import { catalogSignatures } from './oipCatalog.generated'

/** Only placed packages need a library. A PLC may run on an empty floor. */
export function canCompileScene(scene: SceneJSON): boolean {
  return !!scene.packages || scene.parts.every(p => p.type !== 'part')
}

/** Only placed callbacks require the script worker. A library may also
 * contain unused definitions or product descriptions. */
export function hasCallbacks(scene: SceneJSON): boolean {
  const scripts = scene.packages?.filter(pkg => !isOipScript(pkg.behavior))
  if (!scripts?.length) return false
  const ids = new Set(scripts.map(pkg => pkg.id))
  return scene.parts.some(p => p.type === 'part' && ids.has(p.packageId))
}

/** Group membership affects event ownership. Part poses are already world-space. */
export function sceneMetadata(scene: SceneJSON) {
  const parents = Object.fromEntries(scene.parts.flatMap(p => p.parent ? [[p.id, p.parent]] : []))
  const partNames = Object.fromEntries(partDisplayNames(scene.parts))
  return { partNames, ...(Object.keys(parents).length && { parents }) }
}

/** Preserve snap features that cut neighbouring decks or guards. */
export function structureSnap(snap: PartPackage['snap']) {
  const deck = snap?.surfaces?.find(s => s.kind === 'deck' && s.heightParam)
  const edgeMount = snap?.edgeMount
  const mounts = snap?.mounts?.filter(m => m.opens && m.accepts === 'conveyorGuard')
  const trim = edgeMount && (edgeMount.opens || edgeMount.lift || edgeMount.notch)
  if (deck || trim || mounts?.length) {
    return { ...(deck && { surfaces: [deck] }), ...(trim && { edgeMount }), ...(mounts?.length && { mounts }) }
  }
}

/** Identify the live definitions, including script source, independently of
 * project provenance and the editor's render assets. No part code runs here. */
export function nativeScene(scene: SceneJSON, includeSources = false) {
  const sources: object[] = []
  const packages = (scene.packages ?? []).map(pkg => {
    const { id, format, behavior, params, geometry, materials, scriptLinks, interactive, useParam, useLinks, unit,
      conveyor, ports, commsParam, holds, cargo, assembly } = pkg
    const source = {
      id, format, behavior: behavior.replace(/\r\n/g, '\n'), params, geometry, materials, scriptLinks, interactive, useParam,
      useLinks, unit, conveyor, ports, commsParam, holds, cargo, assembly, snap: structureSnap(pkg.snap),
    }
    const signature = sha256Hex(canonicalJson(source))
    if (includeSources && !catalogSignatures.has(signature) && isOipScript(behavior)) sources.push({ ...source, name: pkg.name })
    return { id, signature }
  })
  return { version: scene.version, parts: scene.parts, packages, ...(sources.length ? { sources } : {}) }
}
