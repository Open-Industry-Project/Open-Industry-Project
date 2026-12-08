// ensureFreshPose re-bakes only the subtrees a pose change named (poseRev.ts), and the whole part otherwise.
import { describe, expect, it } from 'vitest'
import { Group, Object3D } from 'three'
import { bumpPoseRev, takeMovedNodes } from '../parts/poseRev'
import { ensureFreshPose } from './viewMatrices'
import type { MatrixHost } from './viewMatrices'
import type { Entry } from './viewTypes'

/** a frozen part: a body that never moves and an arm with a tool on it */
function frozenPart(): { entry: Entry; body: Object3D; arm: Group; tool: Object3D } {
  const root = new Group()
  const body = new Object3D()
  const arm = new Group()
  const tool = new Object3D()
  root.add(body, arm)
  arm.add(tool)
  tool.position.set(0, 1, 0)
  root.traverse((o) => { o.updateMatrix(); o.matrixAutoUpdate = false })
  root.updateWorldMatrix(true, true)
  takeMovedNodes(root)
  const entry = { part: { id: 'p1' }, visual: { object: root }, bakedPoseRev: 0, bakedStructRev: 0 } as unknown as Entry
  return { entry, body, arm, tool }
}
const view = {} as MatrixHost
const y = (o: Object3D): number => o.matrixWorld.elements[13]!

describe('ensureFreshPose', () => {
  it('bakes the named subtree and leaves the rest of the part as it was baked', () => {
    const { entry, body, arm, tool } = frozenPart()
    arm.position.y = 2
    // moved behind the walk's back: a bake that reached the body would show it
    body.position.y = 9
    bumpPoseRev(entry.visual.object, [arm])
    ensureFreshPose(view, entry)
    expect(y(arm)).toBe(2)
    expect(y(tool)).toBe(3) // carried by its parent
    expect(y(body)).toBe(0)
    expect(entry.bakedPoseRev).toBe(1)
  })

  it('bakes the whole part when a change named no nodes', () => {
    const { entry, body, arm, tool } = frozenPart()
    arm.position.y = 2
    body.position.y = 9
    bumpPoseRev(entry.visual.object, [arm])
    bumpPoseRev(entry.visual.object)
    ensureFreshPose(view, entry)
    expect(y(tool)).toBe(3)
    expect(y(body)).toBe(9)
  })

  it('bakes the whole part when its structure changed, and folds a child attached late into the freeze', () => {
    const { entry, arm } = frozenPart()
    const late = new Object3D()
    late.position.y = 4
    entry.visual.object.add(late)
    entry.visual.object.userData.structureVersion = 1
    arm.position.y = 2
    bumpPoseRev(entry.visual.object, [arm])
    ensureFreshPose(view, entry)
    expect(y(late)).toBe(4)
    expect(late.matrixAutoUpdate).toBe(false)
    expect(y(arm)).toBe(2)
  })

  it('bakes a child and its parent named together, in either order', () => {
    const { entry, arm, tool } = frozenPart()
    arm.position.y = 2
    tool.position.y = 5
    bumpPoseRev(entry.visual.object, [tool, arm])
    ensureFreshPose(view, entry)
    expect(y(tool)).toBe(7)
  })
})
