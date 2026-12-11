import { describe, expect, it } from 'vitest'
import { programCountOf, programRowsFromOne, programRowsFromZero, programRowsProblem } from './programRows'
import { PACKAGE_FORMAT, type PartPackage } from './partPackage'
import { upgradeStoredPackage } from './partUpgrade'
import { PROJECT_VERSION, validateProject } from '../project/project'
import { createSdkPart } from '../scene/scene'
import type { SdkPart } from '../types'
import type { ParamSpec } from './partApi'

const JOBS: ParamSpec = { type: 'numberList', arity: 4, default: [], program: { ops: [{ code: 1, label: 'Move', args: [{ kind: 'number' }] }] } }
const ROBOT: PartPackage = {
  format: PACKAGE_FORMAT,
  id: 't.robot',
  name: 'robot',
  params: { jobs: { ...JOBS, default: [] } },
  behavior: 'definePart({ step(){} })',
  geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'box', size: [0.5, 0.5, 0.5] }, offset: [0, 0.25, 0] }], joints: [], bounds: { length: 0.5, width: 0.5, top: 0.5, bottom: 0 } },
}

describe("a program param's rows count their program from 1", () => {
  it('refuses a row whose program is not a whole number from 1, and counts programs up to the highest', () => {
    expect(programRowsProblem([[1, 1, 0, 0], [2, 1, 0, 0]])).toBeNull()
    expect(programRowsProblem([[1, 1, 0, 0], [0, 1, 0, 0]])).toMatch(/^row 2 starts with 0: a row's first number is its program, counted from 1/)
    expect(programRowsProblem([[1.5, 1]])).toMatch(/row 1 starts with 1.5/)
    expect(programRowsFromZero([[0, 1]])).toBe(true)
    expect(programRowsFromOne([[0, 1, 2], [3, 1, 2]])).toEqual([[1, 1, 2], [4, 1, 2]])
    expect(programCountOf([[2, 1]], 1)).toBe(2)
    expect(programCountOf([], 3)).toBe(3)
  })

  it('moves a format-6 package default up one, and leaves a param that is no program alone', () => {
    const old = {
      ...ROBOT,
      format: 6,
      params: { jobs: { ...JOBS, default: [[0, 1, 2, 0], [1, 1, 3, 0]] }, poses: { type: 'numberList', arity: 2, default: [[0, 1]] } },
    }
    const { pkg, repairs } = upgradeStoredPackage(old)
    expect(pkg.format).toBe(PACKAGE_FORMAT)
    expect((pkg.params.jobs as { default: number[][] }).default).toEqual([[1, 1, 2, 0], [2, 1, 3, 0]])
    expect((pkg.params.poses as { default: number[][] }).default).toEqual([[0, 1]])
    expect(repairs).toEqual([])
  })

  it("moves a placed part's rows up one in a project from before format 9, and not in one of format 9", () => {
    const placed = createSdkPart(ROBOT, 'r', [0, 0, 0]) as SdkPart
    const doc = (version: number) => ({ version, name: 'p', packages: [ROBOT], scene: { version: 4, parts: [{ ...placed, params: { ...placed.params, jobs: [[0, 1, 2, 0], [1, 1, 3, 0]] } }] } })
    const jobsOf = (version: number) => {
      const r = validateProject(doc(version))
      if (!r.ok) throw new Error(r.errors.join('; '))
      return (r.project.scene.parts[0] as SdkPart).params.jobs
    }
    expect(jobsOf(7)).toEqual([[1, 1, 2, 0], [2, 1, 3, 0]])
    expect(jobsOf(8)).toEqual([[1, 1, 2, 0], [2, 1, 3, 0]])
    expect(jobsOf(PROJECT_VERSION)).toEqual([[0, 1, 2, 0], [1, 1, 3, 0]])
  })
})
