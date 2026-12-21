import type { MeshPart, ParamValue } from '../parts/partApi'
import { meshShape } from './drawKernel'
import { MeshReader, MAX_DESCRIPTION_VERTICES } from './meshKernel'

const modes = { beltConveyor: 15, curvedConveyor: 16, curvedRoller: 17, spurConveyor: 18, spurRollerConveyor: 19 } as const
type Params = Readonly<Record<string, ParamValue>>

export function conveyorDrawing(name: string | undefined) {
  if (!name || !Object.hasOwn(modes, name)) return
  const mode = modes[name as keyof typeof modes]
  return (params: Params) => draw(mode, params)
}

/** Only read parameters that affect the mesh. GeometryInputs tracks these reads. */
function draw(mode: number, p: Params): MeshPart[] {
  const number = (key: string, fallback: number, min = -Infinity) => {
    const n = p[key]
    return typeof n === 'number' && n > min ? n : fallback
  }
  const straight = mode === 15, arc = mode === 16 || mode === 17, roller = mode === 17 || mode === 19
  const lists = [
    straight ? p.segments : undefined, straight ? p.guardOpenings : arc ? undefined : p.guardGaps, p.guardHoles,
    arc ? undefined : p.guardMitres, arc ? undefined : p.railCuts, arc ? undefined : p.guardExtents, straight ? p.legRests : undefined,
  ]
  const rollerClass = mode !== 19 ? 0 : p.rollerClass === 'heavy' ? 2 : p.rollerClass === 'medium' ? 1 : 0
  const shape = straight
    ? [number('tailLegOffset', 0.15), number('headLegOffset', 0.15), number('tailLegClearance', 1),
        number('headLegClearance', 1), number('legSpacing', 3.05, 0.1), number('exclusionStart', 0), number('exclusionEnd', 0)]
    : arc ? [number('innerRadius', 0.825, 0), number('sweepDeg', 90)]
    : [number('length', 2, 0), number('angleFrontDeg', 30), number('angleBackDeg', 0), roller ? rollerClass : number('conveyorCount', 20)]
  let size = 5 + shape.length + lists.length
  for (let i = 0; i < lists.length; i++) {
    const rows = lists[i]
    if (Array.isArray(rows)) {
      if (rows.length > MAX_DESCRIPTION_VERTICES) throw Error('Drawing exceeded the instruction budget')
      size += rows.length * (i ? 3 : 2)
    }
  }
  const left = arc ? p.innerGuard : p.leftGuard, right = arc ? p.outerGuard : p.rightGuard
  let flags = +(!straight || p.frameRails !== false) | (+(left !== false) << 1) | (+(right !== false) << 2)
  if (straight) flags |= (+(p.legs !== false) << 3) | (+(p.tailLeg !== false) << 4) | (+(p.headLeg !== false) << 5)
    | (+(p.middleLegs !== false) << 6)
  if ((straight || mode === 18) && (p.beltTexture === 'modular' || p.beltTexture === 'slat')) flags |= 128
  const data = new Float64Array(size)
  data.set([number('width', 1.524, straight ? -Infinity : 0), number(roller ? 'frameHeight' : 'height', straight ? 0.28 : 0.17, 0),
    number('guardHeight', 0.15, 0), number('standHeight', 0.75, 0), flags])
  data.set(shape, 5)
  let at = 5 + shape.length
  for (let i = 0; i < lists.length; i++) {
    const rows = lists[i]
    if (!Array.isArray(rows)) { at++; continue }
    data[at++] = rows.length
    for (const row of rows) {
      data[at++] = row[0]!
      data[at++] = row[1]!
      if (i) data[at++] = row[2]!
    }
  }
  return new MeshReader(meshShape(mode, data)).conveyor(mode === 18)
}
