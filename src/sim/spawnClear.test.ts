// Three behaviour-ctx members a feed and a palletizer lean on: ctx.sense(beam).id with ctx.cargo(id) (where the body
// a beam hit is), ctx.spawn({ ifClear, clearGap }) (make an item only where it would not land in other cargo, holding
// one request while the place is taken) and ctx.spawnedTotal() (what the host made, not what was asked for).

import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import { validateScene } from '../core/scene/scene'
import type { PartInstance } from '../core/types'
import { SCENE_VERSION } from '../core/types'
import type { PartPackage } from '../core/parts/partPackage'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'
import type { LiveBox } from './worldTypes'

const Jolt = await initJolt()

const DECK_Y = 1

/** a conveying deck along +X, 6 m long, at `speed` */
const deck = (speed: number): PartPackage =>
  buildPackage(
    {
      id: 'acme.deck',
      name: 'Deck',
      geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [6, 0.04, 1] }, offset: [0, -0.02, 0], conveys: true }], joints: [], bounds: { length: 6, width: 1, top: 0.04 } },
    },
    `definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: ${speed}, y: 0, z: 0 }) } })`,
  )

/** a feed 0.3 m over the deck that asks for a 0.3 m box on every step, and writes how many the host made */
const feed = (opts: string, react = false): PartPackage =>
  buildPackage(
    { id: 'acme.feed', name: 'Feed', geometry: { kind: 'rig', links: [{ name: 'body', collision: 'none', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.6, 0] }], joints: [], bounds: { length: 0.1, width: 0.1, top: 0.7 } } },
    `definePart({ ${react ? 'react' : 'step'}(ctx) { ctx.spawn({ size: [0.3, 0.3, 0.3], offset: [0, 0.3, 0]${opts} }); ctx.writeTag('made', ctx.spawnedTotal()) } })`,
  )

function world(packages: PartPackage[], parts: PartInstance[]): SimWorld {
  const res = validateScene({ version: SCENE_VERSION, packages, parts })
  if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
  return new SimWorld(Jolt, res.scene)
}
const at = (id: string, packageId: string, x: number, y: number): PartInstance => ({ id, type: 'part', packageId, position: [x, y, 0], rotationY: 0, params: {} })
const boxes = (w: SimWorld): LiveBox[] => (w as unknown as { boxes: LiveBox[] }).boxes
const steps = (w: SimWorld, n: number): void => {
  for (let i = 0; i < n; i++) w.step()
}

describe('ctx.spawn ifClear and ctx.spawnedTotal', () => {
  it('over a stopped deck makes one box and holds the rest, and counts only what it made', { timeout: 60000 }, () => {
    const w = world([deck(0), feed(', ifClear: true')], [at('deck', 'acme.deck', 0, DECK_Y), at('feed', 'acme.feed', -2, DECK_Y)])
    try {
      steps(w, 120)
      expect(boxes(w)).toHaveLength(1)
      expect(w.frame().tags?.feed?.made).toBe(1)
    } finally {
      w.dispose()
    }
  })

  it('without ifClear, every request is made', { timeout: 60000 }, () => {
    const w = world([deck(0), feed('')], [at('deck', 'acme.deck', 0, DECK_Y), at('feed', 'acme.feed', -2, DECK_Y)])
    try {
      steps(w, 10)
      expect(boxes(w).length).toBe(10)
      expect(w.frame().tags?.feed?.made).toBe(9) // the count a part reads is the host's as of its call
    } finally {
      w.dispose()
    }
  })

  it('over a running deck makes the held box as soon as the last one has moved clear, and clearGap spaces them', { timeout: 60000 }, () => {
    const run = (opts: string): number[] => {
      const w = world([deck(0.5), feed(opts)], [at('deck', 'acme.deck', 0, DECK_Y), at('feed', 'acme.feed', -2.5, DECK_Y)])
      try {
        steps(w, 60 * 4)
        expect(w.frame().tags?.feed?.made).toBe(boxes(w).length)
        return boxes(w)
          .map((b) => b.body.GetPosition().GetX())
          .sort((a, b) => a - b)
      } finally {
        w.dispose()
      }
    }
    const tight = run(', ifClear: true')
    const spaced = run(', ifClear: true, clearGap: 0.3')
    // a 0.3 m box at 0.5 m/s clears the 0.32 m footprint test in about 0.64 s: some 6 in 4 s
    expect(tight.length).toBeGreaterThanOrEqual(5)
    expect(tight.length).toBeLessThanOrEqual(7)
    for (let i = 1; i < tight.length; i++) expect(tight[i]! - tight[i - 1]!).toBeGreaterThan(0.3)
    // and 0.3 m of clear space ahead of it: fewer boxes, further apart
    expect(spaced.length).toBeLessThan(tight.length)
    for (let i = 1; i < spaced.length; i++) expect(spaced[i]! - spaced[i - 1]!).toBeGreaterThan(0.6)
  })

  it('a reactive feed with a held request is still called, so the request is made', { timeout: 60000 }, () => {
    const w = world([deck(0.5), feed(', ifClear: true', true)], [at('deck', 'acme.deck', 0, DECK_Y), at('feed', 'acme.feed', -2.5, DECK_Y)])
    try {
      steps(w, 60 * 2)
      expect(boxes(w).length).toBeGreaterThanOrEqual(2)
    } finally {
      w.dispose()
    }
  })
})

describe('ctx.cargo', () => {
  // an eye 0.3 m up looking along +Z, which reports the id it sees and that body's centre and size
  const eye = (react: boolean): PartPackage =>
    buildPackage(
      { id: 'acme.eye', name: 'Eye', geometry: { kind: 'rig', links: [{ name: 'lens', shape: { kind: 'box', size: [0.05, 0.05, 0.05] }, offset: [0, 0.3, 0], beam: { range: 3 } }], joints: [], bounds: { length: 0.1, width: 0.1, top: 0.4 } } },
      `definePart({ ${react ? 'react' : 'step'}(ctx) {
        const h = ctx.sense('lens')
        const c = h.id !== undefined ? ctx.cargo(h.id) : null
        ctx.writeTag('id', h.id ?? 0)
        ctx.writeTag('cx', c ? c.position.x : -9)
        ctx.writeTag('cz', c ? c.position.z : -9)
        ctx.writeTag('sy', c ? c.size[1] : -9)
        ctx.writeTag('qw', c ? c.quaternion[3] : -9)
      } })`,
    )

  for (const react of [false, true]) {
    it(`answers where the body a beam hit is, from the next step on${react ? ' (a reactive part that asks is called while it asks)' : ''}`, { timeout: 60000 }, () => {
      const w = world([eye(react)], [at('eye', 'acme.eye', 0, 0)])
      try {
        w.spawnBoxAt(0, 0.2, 1, 0.2, 0.2, 0.2, 0, 10)
        w.step()
        const first = w.frame().tags!.eye!
        // the beam names the body at once; its pose is the answer to this step's request
        expect(first.id).toBe(boxes(w)[0]!.id)
        expect(first.cz).toBe(-9)
        steps(w, 3)
        let t = w.frame().tags!.eye!
        expect(t.cz as number).toBeCloseTo(1, 2)
        expect(t.sy as number).toBeCloseTo(0.4, 5)
        expect(t.qw as number).toBeCloseTo(1, 3)
        // the body moves along the beam's cross axis: the answer follows it, though the beam reads the same
        const bi = (w as unknown as { bodyInterface: { SetPosition(id: unknown, p: unknown, a: number): void } }).bodyInterface
        const p = new Jolt.RVec3(0.05, 0.2, 1)
        bi.SetPosition(boxes(w)[0]!.body.GetID(), p, Jolt.EActivation_Activate)
        Jolt.destroy(p)
        steps(w, 3)
        t = w.frame().tags!.eye!
        expect(t.cx as number).toBeCloseTo(0.05, 2)
      } finally {
        w.dispose()
      }
    })
  }
})
