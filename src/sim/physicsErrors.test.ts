import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import { PHYSICS_ERROR, physicsErrorNames } from './physicsErrors'
import { RigidWorld } from './rigidWorld'

const module = await initContacts()

function pile(count: number) {
  const world = new RigidWorld(module)
  const floor = world.add({ kind:'fixed', shape:[{kind:'box',half:[20,0.5,20]}],
    position:[0,-0.5,0], rotation:[0,0,0,1], friction:0.6 })
  const boxes = Array.from({length:count}, (_,i) => world.add({
    kind:'dynamic', shape:[{kind:'box',half:[0.2,0.2,0.2]}],
    position:[(i%10)*0.5-2.5,0.25+Math.floor(i/10)*0.45,0],
    rotation:[0,0,0,1], mass:1, friction:0.6,
  }))
  return {world,boxes,floor}
}

describe('physics step diagnostics', () => {
  it('keeps all contacts when the number of constraints grows past eight', () => {
    const {world,boxes,floor} = pile(40)
    try {
      let flags = 0
      for (let i=0; i<120; i++) flags |= world.step(1/60)
      expect(flags).toBe(0)
      for (const [i,box] of boxes.entries())
        expect(world.touching(box.id,i<10 ? floor.id : boxes[i-10]!.id)).toBe(true)
    } finally { world.dispose() }
  })

  it('grows temporary storage and finishes each step with all 200 bodies', () => {
    const {world,boxes} = pile(200)
    try {
      const rows = boxes.map(b => ({ key: b.id, local: null }))
      const poses = new Float32Array(rows.length*7)
      const changes = new Uint32Array(rows.length+1)
      for (let i=0; i<60; i++) {
        expect(world.step(1/60)).toBe(0)
        world.sample(rows, !i, poses, changes)
        expect(poses.every(Number.isFinite)).toBe(true)
      }
      expect(world.count).toBe(201)
    } finally { world.dispose() }
  })
})

describe('physicsErrorNames', () => {
  it('names all historical capacity flags', () => {
    expect(physicsErrorNames(PHYSICS_ERROR.contactConstraintsFull)).toEqual(['contactConstraintsFull'])
    expect(physicsErrorNames(PHYSICS_ERROR.manifoldCacheFull | PHYSICS_ERROR.bodyPairCacheFull)).toEqual([
      'manifoldCacheFull', 'bodyPairCacheFull',
    ])
  })

  it('names each quarantined object type and nothing for 0', () => {
    expect(physicsErrorNames(0)).toEqual([])
    expect(physicsErrorNames(8 | 16 | 32)).toEqual(['nonFiniteBody','nonFiniteCollider','nonFiniteParcel'])
  })
})
