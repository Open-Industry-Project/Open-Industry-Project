import { archivedBehavior, shippedBehavior } from './shippedParts.node'
import { describe, expect, it } from 'vitest'
import type { PackageManifest, PartPackage } from '../core/parts/partPackage'
import { scriptedArmJoints } from '../core/flow/robotCarries'
import { buildPackage } from './buildPackage'

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, PackageManifest>
function build(dir: string): PartPackage {
  const manifest = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = shippedBehavior(dir)
  if (!manifest) throw new Error(`no committed part at examples/parts/${dir}`)
  return buildPackage(manifest, behavior)
}

describe('scriptedArmJoints', () => {
  it('lists the joints under the gripper of an arm that declares no robot', () => {
    const scripted: PartPackage = { ...build('six-axis-robot'), behavior: 'definePart({ step(ctx) { ctx.joints.j1 = 0 } })' }
    expect(scriptedArmJoints(scripted)).toEqual(['j1', 'j2', 'j3', 'j4', 'j5', 'j6'])
  })

  it('recognizes the shipped robot and a quoted robot key in a script', () => {
    const robot = build('six-axis-robot')
    expect(scriptedArmJoints(robot)).toEqual([])
    const quoted: PartPackage = { ...robot, behavior: archivedBehavior('six-axis-robot').replace(/^(\s*)robot(\s*):/m, '$1"robot"$2:') }
    expect(quoted.behavior).toMatch(/"robot"\s*:/)
    expect(scriptedArmJoints(quoted)).toEqual([])
  })

  it('leaves out a lift under a gripper, and axes that are servos', () => {
    expect(scriptedArmJoints(build('agv'))).toEqual([])
    expect(scriptedArmJoints(build('gantry'))).toEqual([])
  })
})
