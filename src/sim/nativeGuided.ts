import type { ProjectJSON } from '../core/project/project'
import { beltProducts } from './beltCargo'
import { beltControls, type PanelControl } from './beltControls'
import { beltLibrary, projectSpec } from './beltProject'
import { beltOutputs } from './beltSignals'
import { builtinKind, deviceSpec } from './embeddedBehavior'
import { guidedLayout } from './guidedLayout'
import { sceneMetadata } from './nativeScene'

function panelBindings(controls: PanelControl[]) {
  if (!controls.length) return []
  const panel = beltControls(controls)
  try {
    return controls.map(({ part: { id, packageId }, params, output }) => {
      const { handle } = panel.byId.get(id)!
      const kind = builtinKind(handle)
      const device = deviceSpec(handle)
      return { id, packageId, params, output, kind, ops: device?.ops, reader: device?.reader }
    })
  } finally {
    panel.dispose()
  }
}

/** The image contains signed zeros and unbounded intervals. JSON numbers
 * cannot carry these, so send the exact words once at scene attachment. */
export function nativeGuided(project: Pick<ProjectJSON, 'scene' | 'packages'>, hz: number, plc: unknown) {
  let spec, layout, outputs, products
  const library = beltLibrary(project)
  try {
    spec = projectSpec(project, library)
    layout = guidedLayout(spec)
    outputs = beltOutputs(spec)
    products = beltProducts(spec)
  } catch {
    return
  }
  const { initial, order, shared, eyeLane } = layout
  const { belts, spawners, eyes, sinks, solids, authored = [], stops = [], controls = [] } = spec
  const { keys, shapeRefs, rotations } = products
  const cargo = new Set(authored.map(part => part.id))
  const parts = project.scene.parts.flatMap(p => p.type === 'part' && !cargo.has(p.id)
    ? [{ id: p.id, kind: 'passive' }] : [])
  return {
    version: 1, hz, plc, parts, ...sceneMetadata(project.scene),
    guided: {
      outputs, products: { keys, shapeRefs, rotations },
      spec: { belts, spawners, eyes, sinks, solids, authored,
        stops: stops.map(({ geo: _geo, ...stop }) => stop), controls: panelBindings(controls) },
      layout: {
        ...layout,
        initial: Array.from(new Uint32Array(initial.buffer, initial.byteOffset, 2 * initial.length)),
        order: order && { poses: Array.from(order.poses), rows: Array.from(order.rows) },
        shared: Array.from(shared), eyeLane: Array.from(eyeLane),
      },
    },
  }
}
