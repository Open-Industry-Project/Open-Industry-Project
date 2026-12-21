import { describe, expect, it } from 'vitest'
import { mount, recordPort, rigPackage } from '../../scene/fixture'
import { CUBE } from '../../scene/mesh'

describe('guard hole-panel plates', () => {
  it('shares plates of the same height and reclaims unused shapes', () => {
    const { port } = recordPort()
    const f = mount(rigPackage({
      kind: 'rig', joints: [], links: [{
        name: 'guard', offset: [0, 0.2, 0.5], shape: { kind: 'box', size: [2, 0.2, 0.01] }, sideGuard: 'left',
      }],
    }))
    f.sync(f.part, { ...f.part, id: 'b', position: [3, 0, 0] })
    const cut = (id: string, y?: number) => f.machine(id).recut(y === undefined ? undefined : { holes: { left: [[0, y]], right: [] } })
    const plates = (id: string) => f.machine(id).slots.map(m => m.piece.mesh).filter(m => m !== CUBE)
    const count = () => {
      f.table.releaseUnused()
      f.table.flush(port)
      return f.table.stats.meshes
    }
    const base = count()
    cut('a', 0.2)
    cut('b', 0.2)
    expect(plates('a')).toHaveLength(1)
    expect(plates('a')[0]).toBe(plates('b')[0])
    expect(count()).toBe(base + 1)
    for (const y of [0.21, 0.22, 0.23]) {
      cut('a', y)
      expect(count()).toBe(base + 2)
    }
    cut('a', 0.23)
    expect(count()).toBe(base + 2)
    cut('a')
    expect(plates('a')).toHaveLength(0)
    expect(count()).toBe(base + 1)
    f.sync(f.part)
    f.sync(f.part)
    expect(count()).toBe(base)
    f.dispose()
  })
})
