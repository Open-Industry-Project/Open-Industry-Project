import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { PACKAGE_FORMAT, type PartPackage } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import type { SdkPart } from '../core/types'
import { formatMap, partsMap, PROGRAMS_FROM_ONE, programRowsToOne, sceneToDoc } from './schema'

const ROBOT: PartPackage = {
  format: PACKAGE_FORMAT,
  id: 't.robot',
  name: 'robot',
  params: { jobs: { type: 'numberList', arity: 4, default: [], program: { ops: [{ code: 1, label: 'Move', args: [{ kind: 'number' }] }] } } },
  behavior: 'definePart({ step(){} })',
  geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'box', size: [0.5, 0.5, 0.5] }, offset: [0, 0.25, 0] }], joints: [], bounds: { length: 0.5, width: 0.5, top: 0.5, bottom: 0 } },
}

describe("a room's program rows", () => {
  it('moves a room seeded before then up once, and leaves a room seeded now alone', () => {
    const placed = { ...(createSdkPart(ROBOT, 'r', [0, 0, 0]) as SdkPart) }
    placed.params = { ...placed.params, jobs: [[0, 1, 2, 0]] }
    const packageOf = (id: string) => (id === ROBOT.id ? ROBOT : undefined)
    // read off the room as stored: docToScene would want the package registered
    const jobsIn = (ydoc: Y.Doc) => (partsMap(ydoc).get('r')!.get('params') as Y.Map<unknown>).get('jobs')

    const old = new Y.Doc()
    sceneToDoc({ version: 4, parts: [placed] }, old)
    formatMap(old).delete(PROGRAMS_FROM_ONE) // as a build from before the mark seeded it
    programRowsToOne(old, packageOf, 'test')
    expect(jobsIn(old)).toEqual([[1, 1, 2, 0]])
    expect(formatMap(old).get(PROGRAMS_FROM_ONE)).toBe(true)
    programRowsToOne(old, packageOf, 'test')
    expect(jobsIn(old)).toEqual([[1, 1, 2, 0]])

    const now = new Y.Doc()
    sceneToDoc({ version: 4, parts: [{ ...placed, params: { ...placed.params, jobs: [[1, 1, 2, 0]] } }] }, now)
    programRowsToOne(now, packageOf, 'test')
    expect(jobsIn(now)).toEqual([[1, 1, 2, 0]])
    expect(partsMap(now).size).toBe(1)
  })
})
