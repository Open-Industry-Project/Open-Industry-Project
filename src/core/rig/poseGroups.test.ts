import { expect, it } from 'vitest'
import type { RigGeometry } from '../parts/partPackage'
import { PoseGroups } from './poseGroups'
import { rigPoseBuffer, rigWorldPosesInto, type SubPose } from './rigPose'

const geo: RigGeometry = {
  kind: 'rig',
  links: [
    { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
    { name: 'jaw', parent: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0],
      offsetParams: [{ axis: 1, param: 'lift', scale: 1 }] },
  ],
  joints: [{ name: 'open', type: 'prismatic', axis: [1, 0, 0], link: 'jaw', min: 0, max: 1 }],
}

it('shares the local solution across equal strokes, including mutable command records', () => {
  const groups = new PoseGroups()
  const params = { lift: .3 }
  const a = groups.bind(geo, params, 2, .37)!
  const b = groups.bind(geo, { ...params }, 2, .37)!
  expect(a).toBe(b)
  const commands = { open: .21 }
  const solve = (joints: typeof commands, subs?: Record<string, SubPose>) => {
    const expected = rigWorldPosesInto(rigPoseBuffer(geo), geo, joints, subs, 2, params, .37)
    const actual = b.resolve(rigPoseBuffer(geo), joints, subs)
    expect(actual).toEqual(expected)
    return actual
  }
  const first = solve(commands)
  first.fill(7)
  solve({ ...commands })
  commands.open = .78
  solve(commands)
  solve(commands, { jaw: { rotation: [0, 0, .5] } })
  solve(Object.freeze({ ...commands }))
  solve({ open: .21 })
  expect(groups.bind(geo, { lift: .4 }, 2, .37)).not.toBe(a)
  expect(groups.bind(geo, { lift: .4 }, 1, .37)).not.toBe(a)
  expect(groups.bind(geo, params, 2, 0)).not.toBe(a)
  expect(groups.bind({ ...geo }, params, 2, .37)).not.toBe(a)
})
