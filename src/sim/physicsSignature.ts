import { canonicalJson } from '../core/librarySignature'
import type { PartPackage } from '../core/parts/partPackage'
import { getPackage } from '../core/parts/partRegistry'
import { isOipScript } from '../core/parts/oipSource'
import { sha256Hex } from '../core/sha256'
import type { SceneJSON } from '../core/types'
import type { CompatibilityReason } from './protocol'

export function signature(pkg: PartPackage) {
  return sha256Hex(canonicalJson([pkg.behavior.replace(/\r\n/g, '\n'), pkg.params, pkg.geometry, pkg.conveyor, pkg.commsParam]))
}

/** Run OIP parts and the PLC on one Rust signal bus. */
export function useWebWorld(query: URLSearchParams | null, scene: SceneJSON | undefined, controllerModule: boolean): boolean {
  return webCompatibilityReason(query, scene, controllerModule) === undefined
}

export function webCompatibilityReason(query: URLSearchParams | null, scene: SceneJSON | undefined, controllerModule: boolean): CompatibilityReason | undefined {
  // Its worker shares memory with the world's, so that a scan that never returns can be ended.
  if (controllerModule && globalThis.crossOriginIsolated !== true) return 'controller'
  if (!query) return 'scene'
  if (query.has('world')) return query.get('world') === 'wasm' ? undefined : 'diagnostics'
  if (query.has('plcthread') || query.has('physicsraw') || query.has('perfparts')) return 'diagnostics'
  return scene ? sceneCompatibilityReason(scene) : 'scene'
}

export function canLinkScene(scene: SceneJSON): boolean {
  return sceneCompatibilityReason(scene) === undefined
}

function sceneCompatibilityReason(scene: SceneJSON): CompatibilityReason | undefined {
  const definitions = new Map(scene.packages?.map(pkg => [pkg.id, pkg]))
  const checked = new Set<string>()
  for (const part of scene.parts) {
    if (part.type !== 'part') continue
    if (checked.has(part.packageId)) continue
    const pkg = definitions.get(part.packageId) ?? getPackage(part.packageId)
    if (!pkg) return 'scene'
    if (!isOipScript(pkg.behavior)) return 'javascript'
    checked.add(part.packageId)
  }
  return undefined
}

/** Idle resource hint only. Play verifies the library and the actual layout again. */
export function physicsHints(scene: SceneJSON): string[] | undefined {
  const local = new Map(scene.packages?.map(pkg => [pkg.id, pkg]))
  const seen = new Set<string>()
  const hashes: string[] = []
  for (const part of scene.parts) {
    if (part.type !== 'part' || seen.has(part.packageId)) continue
    const pkg = local.get(part.packageId) ?? getPackage(part.packageId)
    if (!pkg) return
    seen.add(part.packageId)
    hashes.push(signature(pkg))
  }
  return hashes
}
