import { apply } from '../../core/geometry/affine'
import { wallAutoHide } from '../parts/wallAutoHide'
import type { Projection } from '../scene/projection'
import type { ScenePort } from '../scene/table'
import type { SceneCapture } from './format'

/** The replay always frames the line. Keep the near sides out of the way
 * even when the camera zooms beyond the editor's normal cutaway distance. */
export function createCutaway(viewer: Pick<ScenePort, 'update'>, warehouse: SceneCapture['warehouse']) {
  const hidden = new Set<string>()
  return ({ eye }: Pick<Projection, 'eye'>) => {
    if (!warehouse) return
    const [x, y, z] = apply(warehouse.local, eye)
    const walls = wallAutoHide(x, z, warehouse.hx, warehouse.hz, false, true)
    for (const section of warehouse.sections) {
      const { side, rows } = section
      const hide = side === 'roof' ? y >= warehouse.eave : walls[side]
      if (hide === hidden.has(side)) continue
      if (hide) hidden.add(side)
      else hidden.delete(side)
      viewer.update(rows, hide ? section.hidden : section.visible)
    }
  }
}
