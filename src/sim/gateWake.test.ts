// A moving rig wakes the sleeping cargo against it (world.ts RIG_WAKE_MARGIN, RigDriver.restarted). A light item held
// by a stop finger on a running belt can fall asleep there. When the finger pulls away, nothing it touches is left to
// wake the item, and a sleeping body gets no contact callback to carry it on, so it could sit on the running belt
// until something touched it. The host wakes it when the parked rig starts to move. This pins the outcome: the item
// rides on as soon as the gate opens.

import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'
import type { LiveBox } from './worldTypes'

const Jolt = await initJolt()

const DECK_Y = 1
const GATE_X = 1.2

const deck = buildPackage(
  {
    id: 'acme.deck',
    name: 'Deck',
    geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [4, 0.04, 0.6] }, offset: [1, -0.02, 0], conveys: true }], joints: [], bounds: { length: 4, width: 0.6, top: 0.04 } },
  },
  'definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: 0.3, y: 0, z: 0 }) } })',
)

/** a finger across the deck that pulls away from the held box (+X, downstream) while the tag `open` is on */
const gate = buildPackage(
  {
    id: 'acme.gate',
    name: 'Gate',
    geometry: {
      kind: 'rig',
      links: [
        { name: 'carriage', shape: { kind: 'frame' }, offset: [0, 0, 0] },
        { name: 'finger', parent: 'carriage', shape: { kind: 'box', size: [0.02, 0.1, 0.5] }, offset: [0.01, 0.06, 0] },
      ],
      joints: [{ name: 'out', link: 'carriage', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 1 }],
      bounds: { length: 0.05, width: 0.5, top: 0.12 },
    },
  },
  `definePart({ joints: ['out'], step(ctx) { ctx.joints.out = ctx.readTag('open') ? 0.6 : 0 } })`,
)

describe('cargo held at a gate on a running conveyor', () => {
  it('a box asleep at a closed gate rides on within 0.2 s of the gate opening', { timeout: 120000 }, () => {
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [deck, gate],
      parts: [
        { id: 'deck', type: 'part', packageId: 'acme.deck', position: [0, DECK_Y, 0], rotationY: 0, params: {} },
        { id: 'gate', type: 'part', packageId: 'acme.gate', position: [GATE_X, DECK_Y, 0], rotationY: 0, params: {} },
      ],
    })
    if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
    const w = new SimWorld(Jolt, res.scene, { hz: 60 })
    try {
      w.setBehaviorInputTags({ open: false })
      w.spawnBoxAt(GATE_X - 0.3, DECK_Y + 0.1 + 0.002, 0, 0.035, 0.1, 0.035, 0, 0.5)
      for (let i = 0; i < 60 * 6; i++) w.step()
      const box = (w as unknown as { boxes: LiveBox[] }).boxes[0]!
      const held = box.body.GetPosition().GetX()
      expect(held).toBeGreaterThan(GATE_X - 0.15)
      expect(held).toBeLessThan(GATE_X)
      // put it to sleep where it stands, the state the fix is for (a light bottle at a stop falls asleep there)
      const bi = (w as unknown as { bodyInterface: { DeactivateBody(id: unknown): void } }).bodyInterface
      bi.DeactivateBody(box.body.GetID())
      w.step()
      expect(box.body.IsActive()).toBe(false)

      w.setBehaviorInputTags({ open: true })
      for (let i = 0; i < 12; i++) w.step()
      expect(box.body.GetPosition().GetX() - held).toBeGreaterThan(0.01)
    } finally {
      w.dispose()
    }
  })
})
