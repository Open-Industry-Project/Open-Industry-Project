import initJolt from 'jolt-physics'
import type Jolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import { PHYSICS_ERROR, physicsErrorNames } from './physicsErrors'

// The fork's JoltInterface.Step returns the step's EPhysicsUpdateError flags, and its temp allocator takes from malloc
// what a step needs beyond its buffer. Both are checked on raw Jolt: a full contact table is the failure the flags
// exist to show, and a step that outgrows the buffer aborted the process before the fallback.

const J = (await initJolt()) as unknown as typeof Jolt

const NON_MOVING = 0
const MOVING = 1

/** a world with a floor and `count` boxes stacked in columns of ten, a little apart so they fall and settle */
function pile(count: number, tune: (s: Jolt.JoltSettings) => void): { jolt: Jolt.JoltInterface; destroy: () => void } {
  const settings = new J.JoltSettings()
  const objectFilter = new J.ObjectLayerPairFilterTable(2)
  objectFilter.EnableCollision(NON_MOVING, MOVING)
  objectFilter.EnableCollision(MOVING, MOVING)
  const bp = new J.BroadPhaseLayerInterfaceTable(2, 2)
  const bpNM = new J.BroadPhaseLayer(NON_MOVING)
  const bpM = new J.BroadPhaseLayer(MOVING)
  bp.MapObjectToBroadPhaseLayer(NON_MOVING, bpNM)
  bp.MapObjectToBroadPhaseLayer(MOVING, bpM)
  J.destroy(bpNM)
  J.destroy(bpM)
  settings.mObjectLayerPairFilter = objectFilter
  settings.mBroadPhaseLayerInterface = bp
  settings.mObjectVsBroadPhaseLayerFilter = new J.ObjectVsBroadPhaseLayerFilterTable(bp, 2, objectFilter, 2)
  settings.mMaxWorkerThreads = 1
  tune(settings)
  const jolt = new J.JoltInterface(settings)
  J.destroy(settings)
  const bi = jolt.GetPhysicsSystem().GetBodyInterface()

  const add = (half: [number, number, number], at: [number, number, number], moving: boolean): void => {
    const he = new J.Vec3(...half)
    const pos = new J.RVec3(...at)
    const bcs = new J.BodyCreationSettings(
      new J.BoxShape(he, 0.01),
      pos,
      J.Quat.prototype.sIdentity(),
      moving ? J.EMotionType_Dynamic : J.EMotionType_Static,
      moving ? MOVING : NON_MOVING,
    )
    const body = bi.CreateBody(bcs)
    bi.AddBody(body.GetID(), moving ? J.EActivation_Activate : J.EActivation_DontActivate)
    J.destroy(bcs)
    J.destroy(pos)
    J.destroy(he)
  }
  add([20, 0.5, 20], [0, -0.5, 0], false)
  for (let i = 0; i < count; i++) add([0.2, 0.2, 0.2], [(i % 10) * 0.5 - 2.5, 0.25 + Math.floor(i / 10) * 0.45, 0], true)
  return { jolt, destroy: () => J.destroy(jolt) }
}

describe('a physics step reports what it dropped', () => {
  it('returns no flags when the tables have room', () => {
    const w = pile(40, () => {})
    let flags = 0
    for (let i = 0; i < 120; i++) flags |= w.jolt.Step(1 / 60, 1) as number
    w.destroy()
    expect(flags).toBe(0)
  })

  it('returns the contact-constraints-full flag when more bodies touch than the table holds', () => {
    // 40 resting boxes need about 40 floor and 30 box-on-box contacts; the table holds 8
    const w = pile(40, (s) => { s.mMaxContactConstraints = 8 })
    let flags = 0
    for (let i = 0; i < 120; i++) flags |= w.jolt.Step(1 / 60, 1) as number
    w.destroy()
    expect(flags & PHYSICS_ERROR.contactConstraintsFull).toBeTruthy()
    expect(physicsErrorNames(flags)).toContain('contactConstraintsFull')
  })

  it('finishes a step that needs more temporary memory than its buffer', () => {
    // 1 kB is far below what 200 bodies' islands and contacts take in a step; upstream's allocator aborts here
    const w = pile(200, (s) => { s.mTempAllocatorSize = 1024 })
    let flags = 0
    for (let i = 0; i < 60; i++) flags |= w.jolt.Step(1 / 60, 1) as number
    w.destroy()
    expect(flags).toBe(0)
  })
})

describe('physicsErrorNames', () => {
  it('names each flag that is set, and nothing for 0', () => {
    expect(physicsErrorNames(0)).toEqual([])
    expect(physicsErrorNames(PHYSICS_ERROR.manifoldCacheFull | PHYSICS_ERROR.bodyPairCacheFull)).toEqual([
      'manifoldCacheFull',
      'bodyPairCacheFull',
    ])
  })
})
