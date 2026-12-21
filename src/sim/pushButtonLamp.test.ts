/// <reference types="vite/client" />
import { shippedBehavior } from './shippedParts.node'
import { afterEach, describe, expect, it } from 'vitest'
import { create, destroy, stepDirect } from './embeddedBehavior'
import type { BehaviorOutput } from './embeddedBehavior'

// The committed push-button behavior (examples/parts/push-button), driven directly through the embeddable
// runtime (no Contacts/world). Pins the lamp source, which is declared rather than inferred: inferring it (lit from
// `lampTag` when bound, else echoing the press) leaves two real devices unauthorable, a plain unlit button and a
// lamp lit by anything other than this button's own press. On real
// 22 mm gear the light block is a separate module with its own terminals; `lampSource` makes that circuit
// declared. The press-side behaviour (depress, momentary pulse, NC output) must be untouched by all four.
const SOURCE = shippedBehavior('push-button')

const DT = 1 / 60

describe('push button behavior', () => {
  let h = 0
  afterEach(() => {
    if (h > 0) destroy(h)
    h = 0
  })

  const open = (params: Record<string, unknown>) => { h = create(SOURCE, JSON.stringify(params)) }
  const tick = (used = false, tags: Record<string, boolean> = {}): BehaviorOutput =>
    stepDirect(h, { simTime: 0, position: [0, 0, 0], forward: [0, 0, 1], tags, used }, DT)!

  it("'press' (the default) echoes the button, so a freshly placed part still visibly lights", () => {
    open({ momentary: false }) // maintained, so the press latches instead of expiring
    expect(tick().lamps['cap']).toBe(false)
    expect(tick(true).lamps['cap']).toBe(true)
    expect(tick().lamps['cap']).toBe(true) // held by the latch, not by the press tick
  })

  it("'on' lights the cap with no PLC and no press - the power-on indicator wiring", () => {
    open({ lampSource: 'on' })
    expect(tick().lamps['cap']).toBe(true)
  })

  it("'off' stays dark THROUGH a press - a button with no light block fitted", () => {
    open({ lampSource: 'off', momentary: false })
    expect(tick(true).lamps['cap']).toBe(false)
    expect(tick().lamps['cap']).toBe(false)
  })

  it("'tag' hands the lamp to the program: the tag lights it, the press does not", () => {
    open({ lampSource: 'tag', lampTag: 'RunLamp', momentary: false })
    expect(tick(true, { RunLamp: false }).lamps['cap']).toBe(false) // pressed, but the program says dark
    expect(tick(false, { RunLamp: true }).lamps['cap']).toBe(true) // released, but the program says lit
  })

  it("'tag' with nothing wired reads dark - an unbound tag must not fall back to the press", () => {
    open({ lampSource: 'tag', momentary: false }) // no lampTag
    expect(tick(true).lamps['cap']).toBe(false)
  })

  it('the cap depress and the tag output are unaffected by the lamp source', () => {
    for (const lampSource of ['press', 'tag', 'on', 'off']) {
      open({ lampSource, momentary: false, tag: 'Start' })
      expect(tick().subPoses['cap']?.position?.[2] ?? 0).toBe(0)
      const down = tick(true)
      expect(down.subPoses['cap']!.position![2]).toBeLessThan(0) // travels into the housing
      expect(down.tags['Start']).toBe(true)
      destroy(h)
      h = 0
    }
  })

  it('a normally-closed contact still reads TRUE at rest under an always-on lamp', () => {
    open({ lampSource: 'on', normallyClosed: true, tag: 'Stop' })
    const out = tick()
    expect(out.tags['Stop']).toBe(true)
    expect(out.lamps['cap']).toBe(true)
  })

  describe('emergency stop', () => {
    // Rotate the cap around the head axis, 45 mm above the link origin.
    function run(startStruck = false) {
      open({ emergencyStop: true, startStruck, momentary: true, normallyClosed: false, tag: 'EStop', lampSource: 'off' })
      let out: BehaviorOutput | undefined
      return (used = false) => {
        if (used || !out?.idle) out = tick(used)
        return { pose: out.subPoses.cap!, tag: out.tags.EStop }
      }
    }

    it('latches in when struck, turns while still in, then springs out and turns back', () => {
      const tick = run()
      expect(tick().tag).toBe(true) // released: the normally-closed contact is made
      const struck = tick(true)
      expect(struck.tag).toBe(false) // the contact opens on the strike itself...
      expect(struck.pose.position![2]).toBeLessThan(0)
      expect(struck.pose.position![2]).toBeGreaterThan(-0.007) // ...while the head is drawn going in, not jumped
      let held = struck
      for (let i = 0; i < 120; i++) { held = tick(); expect(held.tag).toBe(false) } // latched: it stays in on its own
      // far enough in to see it come back out (8 mm on a 0.1 m head could not be seen retracting)
      expect(held.pose.position![2]).toBeCloseTo(-0.007, 6)

      let turned = 0, twistTicks = 0, s = tick(true)
      while (s.tag === false) {
        twistTicks++
        const turn = s.pose.rotation?.[2] ?? 0
        expect(turn).toBeLessThanOrEqual(0) // clockwise seen from the front, the way the face arrow points
        turned = Math.min(turned, turn)
        expect(s.pose.position![2]).toBeLessThan(0) // still in while it turns
        // the head's own axis (0, 0.045) stays put: R(turn) * axis + offset = axis
        const [px, py] = s.pose.position!
        expect(-0.045 * Math.sin(turn) + px).toBeCloseTo(0, 9)
        expect(0.045 * Math.cos(turn) + py).toBeCloseTo(0.045, 9)
        s = tick()
        expect(twistTicks).toBeLessThan(120)
      }
      expect(turned).toBeLessThan(-0.5) // it really turned, ~43 degrees, before the contact made
      // ...and promptly: the head is out within 0.6 s of the Use (0.8 s read as sluggish in the running sim)
      expect(twistTicks / 60).toBeLessThanOrEqual(0.6)
      // out: the head comes the whole way back out, as a motion, within a tenth of a second or so
      const outDepths: number[] = []
      for (let i = 0; i < 9; i++) { outDepths.push(s.pose.position![2]); s = tick() }
      expect(outDepths.some((d) => d < -0.001 && d > -0.006)).toBe(true) // a frame part-way out
      expect(s.pose.position![2]).toBe(0)
      for (let i = 0; i < 30; i++) s = tick()
      expect(s.pose.rotation).toBeUndefined() // and back at rest
      expect(s.tag).toBe(true)
    })

    it('set to start struck, it opens its contact from the first tick of a run', () => {
      expect(run(true)().tag).toBe(false) // struck: the normally-closed contact is open, so the line cannot start
    })

    it('ignores the momentary and normally-closed switches it overrides', () => {
      const tick = run() // the run sets momentary on and normallyClosed off, the settings an E-stop may not have
      expect(tick().tag).toBe(true) // normally closed regardless
      tick(true)
      for (let i = 0; i < 60; i++) expect(tick().tag).toBe(false) // latched, not a 0.3 s pulse
    })
  })
})
