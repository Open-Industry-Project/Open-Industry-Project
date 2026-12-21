import type { Controller } from '../controller'
import { subtreeIds } from '../scene/hierarchy'
import { withoutMachineParts } from '../scene/machineReferences'
import type { SceneJSON } from '../types'

/** A soft parent owns its subtree. Remove the affected machine instances
 * and port bindings in the same edit, leaving their program definitions. */
export function removeEquipment(scene: SceneJSON, ids: readonly string[], controller?: Controller | null) {
  const removed = new Set(subtreeIds(scene.parts, ids))
  return {
    removed,
    scene: { ...scene, parts: scene.parts.filter(p => !removed.has(p.id)) },
    controller: controller ? withoutMachineParts(controller, removed) : null,
  }
}
