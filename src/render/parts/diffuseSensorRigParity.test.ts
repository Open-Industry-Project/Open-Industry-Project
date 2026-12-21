import { describe, expect, it } from 'vitest'
import { evalPartGeometry } from '../../core/geometry/geometryEval'
import type { MeshPart } from '../../core/parts/partApi'
import { SENSOR_EMIT_Y, SENSOR_EMIT_Z, SENSOR_HEIGHT } from '../../core/types'
import { examplePart, type RigGeo } from './examplePart'

const { behavior: DIFFUSE_BEHAVIOR, geometry: DIFFUSE_RIG, head: DIFFUSE_HEAD } = examplePart<RigGeo>('oip.diffuse-sensor')
const { behavior: LASER_BEHAVIOR, geometry: LASER_RIG, head: LASER_HEAD } = examplePart<RigGeo>('oip.laser-sensor')

// Optical sensors drawn in code must preserve the housing interface that the rest of the app
// places against: beam origin on the window face, guard snap point, declared footprint bounds,
// and LED seating.

const range = (ps: MeshPart[], axis: 0 | 1 | 2): [number, number] => {
  const vs = ps.flatMap((p) => p.desc.positions.filter((_, i) => i % 3 === axis))
  return [Math.min(...vs), Math.max(...vs)]
}

describe('Diffuse and Laser Sensor housing-interface geometry', () => {
  it('diffuse sensor keeps its height, lens face, beam inside the window, bounds and LED placement', () => {
    const geo = DIFFUSE_RIG
    const lens = geo.links.find((l) => l.name === 'lens')!
    const ps = evalPartGeometry(DIFFUSE_BEHAVIOR, {}) ?? []
    // the housing's, without its mounting bracket, whose leg runs on down a conveyor's frame wall
    const housing = ps.filter((p) => p.material !== 'steel')
    const [y0, y1] = range(housing, 1)
    expect(y0).toBeCloseTo(0, 4) // the plug stands on the floor
    expect(y1).toBeCloseTo(SENSOR_HEIGHT, 4)
    // the beam leaves the lens face, where the lens link, the snap point and SENSOR_EMIT_Z all sit
    const body = ps.find((p) => p.material === 'body')!
    expect(range([body], 2)[1]).toBeCloseTo(SENSOR_EMIT_Z, 4)
    expect(lens.offset).toEqual([0, SENSOR_EMIT_Y, SENSOR_EMIT_Z])
    expect(DIFFUSE_HEAD.snap?.mounts?.[0]?.at).toEqual([0, 0, SENSOR_EMIT_Z])
    // ... through the window, not the housing
    const [wy0, wy1] = range(ps.filter((p) => p.material === 'lens'), 1)
    expect(SENSOR_EMIT_Y).toBeGreaterThan(wy0)
    expect(SENSOR_EMIT_Y).toBeLessThan(wy1)
    // the declared footprint is the housing's, not the mounting bracket's
    const [x0, x1] = range(housing, 0)
    const [bz0] = range([body], 2)
    expect(geo.bounds!.length).toBeCloseTo(x1 - x0, 3)
    expect(geo.bounds!.width).toBeCloseTo(SENSOR_EMIT_Z - bz0, 3)
    expect(geo.bounds!.top).toBeCloseTo(SENSOR_HEIGHT, 4)
    // the LED is set into the face, above the window
    const led = geo.links.find((l) => l.name === 'led')!
    expect(led.offset![2]).toBeLessThan(SENSOR_EMIT_Z)
    expect(led.offset![1]).toBeGreaterThan(wy1)
  })

  // On the deeper laser housing the beam origin must sit on its own window face rather than the
  // diffuse sensor's lens face (3.7 cm inside), otherwise every distance reads 3.7 cm long.
  it('laser sensor places the beam origin and snap on its window face, with bounds and LED seated on the housing', () => {
    const geo = LASER_RIG
    const lens = geo.links.find((l) => l.name === 'lens')!
    const ps = evalPartGeometry(LASER_BEHAVIOR, {}) ?? []
    const win = ps.filter((p) => p.material === 'lilac')
    const [, front] = range(ps, 2)
    expect(range(win, 2)[1]).toBeCloseTo(front, 6) // the window is the front face
    expect(lens.offset![2]).toBeCloseTo(front, 6)
    expect(LASER_HEAD.snap?.mounts?.[0]?.at).toEqual([0, 0, lens.offset![2]])
    const [wy0, wy1] = range(win, 1)
    expect(lens.offset![1]).toBeCloseTo((wy0 + wy1) / 2, 6) // through the window's centre
    // the declared footprint is the housing's
    const [x0, x1] = range(ps, 0)
    const [z0, z1] = range(ps, 2)
    expect(geo.bounds!.length).toBeCloseTo(x1 - x0, 3)
    expect(geo.bounds!.width).toBeCloseTo(z1 - z0, 3)
    // on the floor, and the LED sits on the housing (not floating over it) and tops out at the sensor height
    const [y0, y1] = range(ps, 1)
    expect(y0).toBeCloseTo(0, 4)
    const led = geo.links.find((l) => l.name === 'led')!
    const ledHalfY = (led.shape as { size: [number, number, number] }).size[1] / 2
    expect(led.offset![1] - ledHalfY).toBeCloseTo(range(ps.filter((p) => p.material === 'amber'), 1)[1], 4) // the housing's top
    expect(led.offset![1] + ledHalfY).toBeCloseTo(SENSOR_HEIGHT, 4)
    expect(geo.bounds!.top).toBeCloseTo(SENSOR_HEIGHT, 4)
    expect(y1).toBeLessThanOrEqual(SENSOR_HEIGHT)
  })
})
