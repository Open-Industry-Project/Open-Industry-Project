import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { buildPackage } from './buildPackage'
import { shippedBehavior } from './shippedParts.node'
import { openWebProject } from './webProject'

const folder = 'examples/oip-script/checkweigher/'
const scale = buildPackage(JSON.parse(readFileSync(folder + 'manifest.json', 'utf8')),
  readFileSync(folder + 'behavior.oips', 'utf8'))
const box = buildPackage(JSON.parse(readFileSync('examples/parts/box/rig.json', 'utf8')), shippedBehavior('box'))

async function line(mass?: number, x = 0, speed = 0, fallingMass?: number) {
  const parts = [
    { id: 'scale', packageId: scale.id, position: [0, 1, 0], params: { speed } },
    { id: 'feed', packageId: scale.id, position: [-1.2, 1, 0], params: { speed, raw: 'FeedKg' } },
    ...(mass ? [{ id: 'case', packageId: box.id, position: [x, 1.2, 0], params: { mass } }] : []),
    ...(fallingMass ? [{ id: 'top', packageId: box.id, position: [x, 1.66, 0], params: { mass: fallingMass } }] : []),
  ].map(part => ({ ...part, type: 'part', rotationY: 0 }))
  const project = await openWebProject(new TextEncoder().encode(JSON.stringify({
    name: 'Scale', version: 9, simHz: 100, packages: [scale, box], scene: { version: 4, parts },
  })))
  return project.instance({ recordInputs: true })
}

it.each([
  [undefined, undefined], [7, 'Underweight'], [8, 'InRange'], [10, 'InRange'], [10.5, 'InRange'], [12, 'Overweight'],
] as const)('weighs a stationary %s kg case once and retains the grade', async (mass, grade) => {
  const run = await line(mass)
  try {
    run.step(14)
    expect(run.frame().tags?.scale).toMatchObject({ Valid: false, Count: 0 })
    for (const steps of [76, 810]) {
      run.step(steps)
      const tags = run.frame().tags!.scale!
      expect(tags.RawKg).toBeCloseTo(mass ?? 0, 1)
      expect(tags.MeasuredKg).toBeCloseTo(mass ?? 0, 1)
      expect(tags).toMatchObject({
        Valid: !!grade, Count: grade ? 1 : 0, Underweight: grade === 'Underweight',
        InRange: grade === 'InRange', Overweight: grade === 'Overweight',
      })
    }
  } finally { run.dispose() }
})

it('starts a new settling window when another load lands on the case', async () => {
  // The top box falls 60 mm while the first 7 kg reading settles.
  const run = await line(7, 0, 0, 3)
  try {
    run.step(8)
    expect(run.frame().tags!.scale!.RawKg).toBeCloseTo(7, 1)
    run.step(12)
    const changed = run.frame().tags!.scale!
    expect(changed.RawKg).toBeCloseTo(10, 1)
    expect(changed).toMatchObject({ Valid: false, Count: 0 })
    run.step(50)
    const settled = run.frame().tags!.scale!
    expect(settled.MeasuredKg).toBeCloseTo(10, 1)
    expect(settled).toMatchObject({ Valid: true, InRange: true, Count: 1 })
  } finally { run.dispose() }
})

it('keeps a stationary shared load out of the decision window', async () => {
  const run = await line(10, -0.6)
  try {
    run.step(900)
    const tags = run.frame().tags!
    expect(tags.feed!.FeedKg).toBeCloseTo(5, 1)
    expect(tags.scale!.RawKg).toBeCloseTo(5, 1)
    expect(tags.scale).toMatchObject({ AtSeam: true, Valid: false, Count: 0 })
  } finally { run.dispose() }
})

it('transfers a moving case between cells and grades only its full weight', async () => {
  const run = await line(10, -1.2, 0.4)
  let crossed = false
  try {
    for (let i = 0; i < 60; i++) {
      run.step(5)
      const { positions, tags } = run.frame()
      const x = positions[0]!
      const kg = tags!.scale!.RawKg as number
      if (x < -0.95) expect(kg).toBe(0)
      if (Math.abs(x + 0.6) < 0.05) {
        expect(kg).toBeGreaterThan(2)
        expect(kg).toBeLessThan(8)
        expect(kg + Number(tags!.feed!.FeedKg)).toBeCloseTo(10, 1)
        expect(tags!.scale).toMatchObject({ AtSeam: true, Valid: false, Count: 0 })
        crossed = true
      }
    }
    expect(crossed).toBe(true)
    const result = run.frame().tags!.scale!
    expect(result).toMatchObject({ Valid: true, InRange: true, Count: 1 })
    expect(result.MeasuredKg).toBeCloseTo(10, 1)
  } finally { run.dispose() }
})
