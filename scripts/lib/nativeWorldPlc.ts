import type { ProjectJSON } from '../../src/core/project/project'
import { DEFAULT_SCAN_MS } from '../../src/plc/scanSettings'
import { prepareScene, projectControllers } from '../../src/sim/projectRuntime'
import { nativePlcRequest, nativePorts } from '../../src/sim/nativePlcPlan'

/** The authored program and its field names are static. The headless runtime
 * compiles its own code, assigns offsets and schedules the controller. */
export function plcConfig(project: ProjectJSON) {
  if (project.module) throw Error('The native world requires a source controller')
  const { scene, hz } = prepareScene(project)
  const { programs, links, driven } = projectControllers(scene, project.stProgram ?? '', project.controller,
    project.stScanMs ?? DEFAULT_SCAN_MS)
  if (!programs.length) return null
  // The CLI never sends watch snapshots and can run much larger programs.
  const plc = nativePlcRequest(programs, nativePorts(links, false), hz, driven ?? undefined)
  if (!plc) throw Error('The native world requires local source controllers with supported I/O')
  return plc
}
