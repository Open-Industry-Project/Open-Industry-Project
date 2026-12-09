import initJolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { unregisterPackage } from '../../core/parts/partRegistry'
import { PROJECT_VERSION } from '../../core/project/project'
import type { ProjectJSON } from '../../core/project/project'
import type { TestSpec } from '../../core/project/projectTest'
import { SCENE_VERSION } from '../../core/types'
import type { SdkPart } from '../../core/types'
import { buildPackage } from '../../sim/buildPackage'
import { runProjectTest } from './projectTestRunner'

// A drawn part that conveys nothing (a sign, a lamp) has no body for the sim to move, and its behavior still runs:
// it reads the tags the program writes and writes the ones the program reads.

const Jolt = await initJolt()

const PROGRAM = `
VAR_INPUT
  Go : BOOL;
  Count : INT;
END_VAR
VAR_OUTPUT
  Lit : BOOL;
  Seen : INT;
END_VAR
Lit := Go;
Seen := Count;
`

const PARAMS = `params: {
    litTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Lit' },
    countTag: { type: 'tag', dir: 'out', stType: 'INT', default: 'Count' },
  },
  geometry(g) { return g.box([0.2, 0.2, 0.2], [0, 0.1, 0]) },`

const BODY = `ctx.writeNumber(ctx.params.countTag, ctx.readTag(ctx.params.litTag) ? 7 : 3)`

function project(callback: 'step' | 'react'): ProjectJSON {
  const pkg = buildPackage(
    { id: 'test.sign', name: 'Sign', geometry: { kind: 'drawn', bounds: { length: 0.2, width: 0.2, top: 0.2 } } },
    `definePart({\n  ${PARAMS}\n  ${callback}(ctx) { ${BODY} },\n})`,
  )
  const part = { id: 'sign', type: 'part', packageId: 'test.sign', position: [0, 0, 0], rotationY: 0, params: {} } as SdkPart
  return { version: PROJECT_VERSION, name: 'Drawn sign', packages: [pkg], scene: { version: SCENE_VERSION, parts: [part] }, stProgram: PROGRAM }
}

describe('a drawn part that does not convey', () => {
  afterEach(() => unregisterPackage('test.sign'))

  for (const callback of ['step', 'react'] as const) {
    it(`runs its ${callback}: it writes a tag, and follows the tag it reads`, () => {
      const spec: TestSpec = {
        duration: 1,
        inputs: [{ at: 0.5, tag: 'Go', value: true }],
        checks: [
          { at: 0.4, tag: 'Seen', equals: 3 },
          { at: 0.9, tag: 'Seen', equals: 7 },
        ],
      }
      const result = runProjectTest(Jolt, project(callback), spec)
      expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
      expect(result.ok).toBe(true)
    })
  }
})
