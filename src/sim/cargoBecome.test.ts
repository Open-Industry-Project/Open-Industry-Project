import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import { validateScene } from '../core/scene/scene'
import type { PartInstance } from '../core/types'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'
import { marksOf } from './worldTypes'
import type { LiveBox } from './worldTypes'

// ctx.become: a machine turns the items in a zone into another product where they stand. A labeller makes a plain
// jar a labelled one. The item is the same item: it stays where it was and keeps moving as it was, keeps its marks
// and its age, and is not counted as finished. Left alone: an item already that product, and one a hand holds.

const Contacts = await initContacts()

const DECK_Y = 1
const H = 0.16
const SPEED = 0.3

// a conveying deck along +X, running at SPEED
const deck = buildPackage(
  {
    id: 'acme.deck',
    name: 'Deck',
    geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [6, 0.04, 1] }, offset: [0, -0.02, 0], conveys: true }], joints: [], bounds: { length: 6, width: 1, top: 0.04 } },
  },
  `definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: ${SPEED}, y: 0, z: 0 }) } })`,
)
const cargo = (id: string): ReturnType<typeof buildPackage> =>
  buildPackage({ id, name: id, geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 0.07, width: 0.07, height: H } } }, 'definePart({ step() {} })')

/** a machine with a zone 0.4 m long at its origin; `script` runs each step */
const machine = (script: string): ReturnType<typeof buildPackage> =>
  buildPackage(
    {
      id: 'acme.machine',
      name: 'Machine',
      geometry: {
        kind: 'rig',
        links: [{ name: 'station', hidden: true, collision: 'none', shape: { kind: 'box', size: [0.4, 0.4, 0.4] }, offset: [0, 0.2, 0], zone: { size: [0.4, 0.4, 0.4] } }],
        joints: [],
        bounds: { length: 0.4, width: 0.4, top: 0.4 },
      },
    },
    `let seen = 0
     definePart({ step(ctx) { ${script} } })`,
  )

const piece = (id: string, packageId: string, x: number): PartInstance => ({ id, type: 'part', packageId, position: [x, DECK_Y + H / 2, 0], rotationY: 0, params: {} })

function world(script: string, parts: PartInstance[]): SimWorld {
  const res = validateScene({
    version: SCENE_VERSION,
    packages: [deck, cargo('acme.jar'), cargo('acme.labelled'), machine(script)],
    parts: [
      { id: 'deck', type: 'part', packageId: 'acme.deck', position: [0, DECK_Y, 0], rotationY: 0, params: {} },
      { id: 'm', type: 'part', packageId: 'acme.machine', position: [0, DECK_Y, 0], rotationY: 0, params: {} },
      ...parts,
    ],
  })
  if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
  return new SimWorld(Contacts, res.scene)
}

const boxes = (w: SimWorld): LiveBox[] => (w as unknown as { boxes: LiveBox[] }).boxes
const steps = (w: SimWorld, n: number): void => {
  for (let i = 0; i < n; i++) w.step()
}
const x = (b: LiveBox): number => b.body.position[0]

describe('ctx.become', () => {
  it('turns the item in the zone into the product, where it stands and moving as it was, with its marks and age', () => {
    // on the deck upstream of the zone, so it rides into it; the machine marks it on its first step in the zone and
    // turns it two steps later
    const w = world(
      `if (ctx.zone('station', { part: 'acme.jar' }) > 0) { seen++; if (seen === 1) ctx.mark('station', 'scanned', true); if (seen === 3) ctx.become('station', 'acme.labelled') }`,
      [piece('j1', 'acme.jar', -0.5), piece('j2', 'acme.jar', -1.5)],
    )
    const [j1, j2] = boxes(w)
    const born = j1!.spawnTime
    let before = Number.NaN
    for (let i = 0; i < 300 && boxes(w).includes(j1!); i++) {
      before = x(j1!) // read while its body is still there: the swap frees it
      w.step()
    }
    const all = boxes(w)
    const labelled = all.find((b) => b.product === 'acme.labelled')
    expect(labelled).toBeDefined()
    expect(all.includes(j1!)).toBe(false)
    // where the jar was (a step's ride on), still riding the deck
    expect(x(labelled!) - before).toBeGreaterThan(-0.002)
    expect(x(labelled!) - before).toBeLessThan(0.02)
    const v = labelled!.body.linear
    expect(v[0]).toBeCloseTo(SPEED, 1)
    // the same item: its marks and its age carried over, and nothing counted as finished
    expect(marksOf(labelled!)?.scanned).toBe(true)
    expect(labelled!.spawnTime).toBe(born)
    expect(w.measurements().completedTotal).toBe(0)
    // the jar outside the zone is still a jar
    expect(all.includes(j2!)).toBe(true)
    expect(j2!.product).toBe('acme.jar')
    w.dispose()
  })

  it('leaves an item that already is that product, and keeps the count of items', () => {
    const w = world(`ctx.become('station', 'acme.labelled')`, [piece('l1', 'acme.labelled', 0)])
    const [l1] = boxes(w)
    steps(w, 10)
    expect(boxes(w)).toEqual([l1])
    w.dispose()
  })

  it('leaves an item a hand holds', () => {
    const w = world(`ctx.become('station', 'acme.labelled')`, [piece('j1', 'acme.jar', 0)])
    const [j1] = boxes(w)
    w.grabBody(j1!.id)
    steps(w, 5)
    expect(boxes(w)[0]!.product).toBe('acme.jar')
    w.releaseBody(j1!.id)
    steps(w, 3)
    expect(boxes(w).map((b) => b.product)).toEqual(['acme.labelled'])
    w.dispose()
  })

  it('changes nothing for a part that is not cargo in the project', () => {
    const w = world(`ctx.become('station', 'acme.nothing'); ctx.become('station', 'acme.deck')`, [piece('j1', 'acme.jar', 0)])
    steps(w, 5)
    expect(boxes(w).map((b) => b.product)).toEqual(['acme.jar'])
    w.dispose()
  })
})
