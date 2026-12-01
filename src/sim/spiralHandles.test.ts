// Dragging a spiral conveyor's handles carries the conveyors butted to its ends (core carryButtedConveyors): the
// shipped spiral and belt, snapped as the spiral demo has them.
import { describe, expect, it } from 'vitest'
import type { PackageManifest, PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { registerPackage } from '../core/parts/partRegistry'
import { conveyorEndsOf } from '../core/parts/partGeometry'
import { carryButtedConveyors, helixGizmoOf } from '../core/conveyor/helixHandles'
import { computeSceneLegRests } from '../core/legRests'
import type { PartInstance, SdkPart } from '../core/types'
import { buildPackage } from './buildPackage'

const RIGS = import.meta.glob('../../examples/parts/{spiral-conveyor,belt-conveyor,despawner,box-spawner}/rig.json', { eager: true, import: 'default' }) as Record<string, { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[]; conveyor?: PackageManifest['conveyor'] }>
const BEHAVIORS = import.meta.glob('../../examples/parts/{spiral-conveyor,belt-conveyor,despawner,box-spawner}/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
function load(dir: string): PartPackage {
  const m = RIGS[`../../examples/parts/${dir}/rig.json`]!
  const pkg = buildPackage({ id: m.id, name: m.name, geometry: m.geometry, ...(m.conveyor ? { conveyor: m.conveyor } : {}) }, BEHAVIORS[`../../examples/parts/${dir}/behavior.ts`]!)
  registerPackage(pkg)
  return pkg
}
const SPIRAL = load('spiral-conveyor')
const BELT = load('belt-conveyor')
const DESPAWNER = load('despawner')
const SPAWNER = load('box-spawner')

/** a 3 m belt butted to the spiral end `at`, flowing on from the outlet or into the inlet */
function beltOn(id: string, spiral: SdkPart, at: 'front' | 'back'): SdkPart {
  const e = conveyorEndsOf(spiral).find((x) => x.end === at)!
  const sign = at === 'front' ? 1 : -1 // the belt's flow, along the end's outward direction or against it
  const b = createSdkPart(BELT, id, [0, 0, 0], Math.atan2(-sign * e.outZ, sign * e.outX))
  Object.assign(b.params, { segments: [[3, 0]], width: 0.6 })
  const mine = conveyorEndsOf(b).find((x) => x.end === (at === 'front' ? 'back' : 'front'))!
  b.position = [e.x - mine.x, e.y - mine.y, e.z - mine.z]
  return b
}

describe('spiral handles in a line', () => {
  it('declares its handles on the rise param', () => {
    const s = createSdkPart(SPIRAL, 's', [0, 0.8, 0], 0)
    expect(helixGizmoOf(s)?.keys).toEqual({ rise: 'rise', turns: 'turns', innerRadius: 'innerRadius', width: 'width', inletLead: 'inletLead', outletLead: 'outletLead', inletAngle: 'turns' })
  })

  for (const [what, params] of [['rise', { rise: 4.2 }], ['turns', { turns: 2.75 }], ['width', { width: 0.8 }]] as const) {
    it(`a ${what} drag carries the butted belts with the ends it moves`, () => {
      const s = createSdkPart(SPIRAL, 's', [1, 0.8, -2], 0.4)
      const outfeed = beltOn('out', s, 'front')
      const infeed = beltOn('in', s, 'back')
      const loose = createSdkPart(BELT, 'far', [9, 0.8, 9], 0)
      const after = { ...s, params: { ...s.params, ...params } } as PartInstance
      const moved = carryButtedConveyors([s, outfeed, infeed, loose], s, after)
      expect(moved.some((p) => p.id === 'far')).toBe(false)
      // every end of the edited spiral still meets its belt: same place, facing it
      for (const [end, beltId] of [['front', 'out'], ['back', 'in']] as const) {
        const e = conveyorEndsOf(after).find((x) => x.end === end)!
        const belt = moved.find((p) => p.id === beltId) ?? (beltId === 'out' ? outfeed : infeed)
        const m = conveyorEndsOf(belt).find((x) => x.end === (end === 'front' ? 'back' : 'front'))!
        expect(Math.hypot(m.x - e.x, m.y - e.y, m.z - e.z)).toBeLessThan(1e-6)
        expect(m.outX * e.outX + m.outZ * e.outZ).toBeCloseTo(-1, 9)
      }
      // a rise or turns drag leaves the inlet where it is, so the infeed stays put
      if (what !== 'width') expect(moved.some((p) => p.id === 'in')).toBe(false)
    })
  }

  it('drops the legs of the belt over the spiral at its outlet, and keeps the infeed legs', () => {
    const s = createSdkPart(SPIRAL, 's', [0, 0.8, 0], 0)
    const outfeed = beltOn('out', s, 'front')
    const infeed = beltOn('in', s, 'back')
    const rests = computeSceneLegRests([s, outfeed, infeed])
    expect(rests.has('in')).toBe(false)
    const rows = rests.get('out')!
    // the stretch from the outfeed's tail over the spiral, its feet raised to the bed: the legs there are dropped
    const stand = outfeed.params.standHeight as number
    expect(rows[0]![0]).toBeLessThanOrEqual(0.2)
    expect(rows[0]![2]).toBeCloseTo(stand, 3)
  })

  it('carries what rides a carried belt: a spawner over it and a despawner at its end, not a part elsewhere', () => {
    const s = createSdkPart(SPIRAL, 's', [0, 0.8, 0], 0)
    const outfeed = beltOn('out', s, 'front')
    const infeed = beltOn('in', s, 'back')
    // the outfeed runs -Z from the outlet; its far end is 3 m on
    const tail = conveyorEndsOf(outfeed).find((x) => x.end === 'front')!
    const sink = createSdkPart(DESPAWNER, 'sink', [tail.x, tail.y, tail.z - 0.1], 0)
    Object.assign(sink.params, { length: 0.8, width: 0.8, height: 0.6 })
    const feedEnd = conveyorEndsOf(infeed).find((x) => x.end === 'back')!
    const feed = createSdkPart(SPAWNER, 'feed', [feedEnd.x, feedEnd.y + 0.7, feedEnd.z - 0.3], 0)
    const away = createSdkPart(DESPAWNER, 'away', [9, 0, 9], 0)
    const after = { ...s, params: { ...s.params, rise: 4 } } as PartInstance
    const moved = carryButtedConveyors([s, outfeed, infeed, sink, feed, away], s, after)
    expect(moved.map((p) => p.id).sort()).toEqual(['out', 'sink'])
    expect(moved.find((p) => p.id === 'sink')!.position[1]).toBeCloseTo(sink.position[1] + 1, 9)
    // a width drag moves the inlet, so the infeed and the spawner over it go with it
    const wider = { ...s, params: { ...s.params, width: 0.8 } } as PartInstance
    const moved2 = carryButtedConveyors([s, outfeed, infeed, sink, feed, away], s, wider).map((p) => p.id).sort()
    expect(moved2).toEqual(['feed', 'in', 'out', 'sink'])
  })
})
