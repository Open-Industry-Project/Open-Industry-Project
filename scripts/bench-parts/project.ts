import { createHash } from 'node:crypto'
import { watchKeysOf } from '../../src/core/watchTable'
import type { ContactModule } from '../../src/sim/world'
import { projectEngine } from '../bench-sim/projectEngine'
import { loadProject } from '../bench-sim/loadProject'

export const prepare = loadProject

export function simulate(contacts: ContactModule, project: Awaited<ReturnType<typeof prepare>>, verify: boolean) {
  const engine = projectEngine(contacts, project)
  const { world: w, controller: host } = engine
  const simHz = w.hz
  try {
    const hash = createHash('sha256')
    const warm = 2 * simHz
    const ticks = 10 * simHz
    let start = 0
    for (let i = 0; i < warm + ticks; i++) {
      if (i === warm) start = performance.now()
      engine.step()
      const f = w.frame()
      if (verify) {
        hash.update(JSON.stringify([f.tags, f.joints, f.conveyorSpeeds, f.beamHits, f.lamps, f.values, f.count]))
        hash.update(f.positions).update(f.quats)
      }
    }
    const stepMs = (performance.now() - start) / ticks
    if (w.physicsErrors.steps) throw new Error('Physics error during project run')
    const watch = host?.snapshot().watch
    if (watch) hash.update(JSON.stringify(watchKeysOf(watch).map(k => [k, watch[k]])))
    hash.update(String(w.measurements().completedTotal))
    return { stepMs, fingerprint: hash.digest('hex') }
  } finally {
    engine.dispose()
  }
}
