// Which nodes a pose change moved (poseRev.ts): the view re-bakes and refreshes only those when every change since the
// last bake named its own.
import { describe, expect, it } from 'vitest'
import { Group, Object3D } from 'three'
import { bumpPoseRev, takeMovedNodes, visualPoseEpoch } from './poseRev'

describe('bumpPoseRev / takeMovedNodes', () => {
  it('hands back the nodes the bumps named, once', () => {
    const root = new Group()
    const a = new Object3D()
    const b = new Object3D()
    const epoch = visualPoseEpoch()
    bumpPoseRev(root, [a])
    bumpPoseRev(root, [a, b])
    expect(root.userData.poseRev).toBe(2)
    expect(visualPoseEpoch()).toBe(epoch + 2)
    expect(takeMovedNodes(root)).toEqual([a, b])
    // taken: a pose counter that moves with nothing recorded is a whole-subtree change
    expect(takeMovedNodes(root)).toBeNull()
  })

  it('is the whole subtree once any bump names no nodes, whatever came before or after', () => {
    const root = new Group()
    const a = new Object3D()
    bumpPoseRev(root, [a])
    bumpPoseRev(root)
    bumpPoseRev(root, [a])
    expect(takeMovedNodes(root)).toBeNull()
    // and the next change starts clean
    bumpPoseRev(root, [a])
    expect(takeMovedNodes(root)).toEqual([a])
  })

  it('keeps each root its own list', () => {
    const one = new Group()
    const two = new Group()
    const a = new Object3D()
    bumpPoseRev(one, [a])
    bumpPoseRev(two)
    expect(takeMovedNodes(one)).toEqual([a])
    expect(takeMovedNodes(two)).toBeNull()
  })
})
