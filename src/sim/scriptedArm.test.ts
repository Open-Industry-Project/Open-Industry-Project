import { describe, expect, it } from 'vitest'
import type { PackageManifest, PartPackage } from '../core/parts/partPackage'
import { scriptedArmJoints } from '../core/flow/robotCarries'
import { buildPackage } from './buildPackage'

// check-part says when a part's script moves a gripper through an arm's joints, since the host's robot controller
// could run that arm from data. No shipped part should draw the note.

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, PackageManifest>
const BEHAVIORS = import.meta.glob('../../examples/parts/*/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
function build(dir: string): PartPackage {
  const manifest = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = BEHAVIORS[`../../examples/parts/${dir}/behavior.ts`]
  if (!manifest || behavior === undefined) throw new Error(`no committed part at examples/parts/${dir}`)
  return buildPackage(manifest, behavior.replace(/\r\n/g, '\n'))
}
const DIRS = Object.keys(RIGS).map((k) => k.split('/').at(-2)!).filter((d) => BEHAVIORS[`../../examples/parts/${d}/behavior.ts`] !== undefined)

describe('scriptedArmJoints', () => {
  it.each(DIRS)('%s: is a robot, or moves no gripper through two joints of its own', (dir) => {
    expect(scriptedArmJoints(build(dir))).toEqual([])
  })

  it('lists the joints under the gripper of an arm that declares no robot', () => {
    const scripted: PartPackage = { ...build('six-axis-robot'), behavior: 'definePart({ step(ctx) { ctx.joints.j1 = 0 } })' }
    expect(scriptedArmJoints(scripted)).toEqual(['j1', 'j2', 'j3', 'j4', 'j5', 'j6'])
  })

  it('reads a robot declared under a quoted key as a robot', () => {
    const robot = build('six-axis-robot')
    const quoted: PartPackage = { ...robot, behavior: robot.behavior.replace(/^(\s*)robot(\s*):/m, '$1"robot"$2:') }
    expect(quoted.behavior).toMatch(/"robot"\s*:/)
    expect(scriptedArmJoints(quoted)).toEqual([])
  })

  it('leaves out a lift under a gripper, and axes that are servos', () => {
    expect(scriptedArmJoints(build('agv'))).toEqual([])
    expect(scriptedArmJoints(build('gantry'))).toEqual([])
  })
})
