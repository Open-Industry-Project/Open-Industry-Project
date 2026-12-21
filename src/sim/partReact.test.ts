// A reactive part (definePart's `react`): when the host calls it, and that what it commanded stands in between
// (partSleep.ts).
import initContacts from './contactModule'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { clearPackages } from '../core/parts/partRegistry'
import type { PartPackage } from '../core/parts/partPackage'
import { SCENE_VERSION } from '../core/types'
import type { SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'
import { create, destroy, stepDirect } from './embeddedBehavior'
import { validatePart } from './validatePart'
import { SimWorld } from './world'
import { waitCheck } from './partSleep'

const Contacts = await initContacts()

const manifest: PackageManifest = {
  id: 'test.reactive-deck',
  name: 'Reactive Deck',
  category: 'Equipment',
  geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [6, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 6, width: 1, top: 0.05, bottom: -0.1 } },
}

// counts its calls on a tag, runs its deck while Go is on, and runs on for `hold` more steps after a call that saw Go rise
const source = `
let calls = 0
let left = 0
definePart({
  params: { hold: { type: 'number', default: 0 } },
  react(ctx) {
    calls++
    ctx.writeNumber('Calls', calls)
    if (ctx.rising('Go')) left = ctx.params.hold
    if (left > 0) { left -= 1; ctx.again() }
    const s = ctx.readTag('Go') ? 1 : 0
    ctx.setSurfaceVelocity({ x: ctx.forward.x * s, y: 0, z: ctx.forward.z * s })
  },
})
`

function worldWith(params: Record<string, unknown> = {}, opts: { wakeAllParts?: boolean } = {}, script = source): SimWorld {
  clearPackages()
  const pkg: PartPackage = buildPackage(manifest, script)
  const part = { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params }
  return new SimWorld(Contacts, { version: SCENE_VERSION, parts: [part], packages: [pkg] } as unknown as SceneJSON, opts)
}
const calls = (w: SimWorld): number => w.behaviorTagWrites().Calls as number
const steps = (w: SimWorld, n: number): void => {
  for (let i = 0; i < n; i++) w.step()
}

describe('a reactive part', () => {
  // every part left out of a step unasked is asked the long way too, and the two must agree (partSleep.ts)
  beforeAll(() => void (waitCheck.on = true))
  afterAll(() => void (waitCheck.on = false))

  it('wakes a parked clock at the earliest deadline and replaces it on an input change', () => {
    const w = worldWith({}, {}, `
      let n = 0
      definePart({ params: {}, react(ctx) {
        const now = ctx.clock()
        const delay = ctx.readTag('Long') ? 10 : 5
        ctx.wakeAt(now + (delay - 0.5) * ctx.dt)
        ctx.wakeAt(now + 100)
        ctx.writeNumber('Calls', ++n)
      } })
    `)
    try {
      steps(w, 5)
      expect(calls(w)).toBe(1)
      w.step()
      expect(calls(w)).toBe(2)
      w.setBehaviorInputTags({ Long: true })
      steps(w, 10)
      expect(calls(w)).toBe(3)
      w.step()
      expect(calls(w)).toBe(4)
    } finally { w.dispose() }
  })

  it('wakes on the step a periodic clock wraps, including fractional rounding', () => {
    const w = worldWith({}, {}, `
      let n = 0
      definePart({ params: {}, react(ctx) {
        ctx.writeNumber('Time', ctx.clock(1))
        ctx.wakeAt(1)
        ctx.writeNumber('Calls', ++n)
      } })
    `)
    try {
      let now = 0, expected = 1
      for (let i = 0; i < w.hz * 4; i++) {
        now += 1 / w.hz
        if (now >= 1) { now %= 1; expected++ }
        w.step()
        expect(calls(w)).toBe(expected)
        if (now < 1 / w.hz) expect(w.behaviorTagWrites().Time).toBe(now)
      }
    } finally { w.dispose() }
  })

  it('waits on a stable zone count and resumes tracking ages when requested', () => {
    clearPackages()
    const pkg = buildPackage({ ...manifest, geometry: { kind: 'rig', links: [
      { name: 'bay', shape: { kind: 'box', size: [2, 2, 2] }, offset: [0, 0, 0],
        collision: 'none', zone: { size: [2, 2, 2] } },
    ], joints: [] } }, `
      let calls = 0
      definePart({ params: {}, react(ctx) {
        ctx.writeNumber('Calls', ++calls)
        ctx.writeNumber('Count', ctx.zone('bay'))
        if (ctx.readTag('Track')) ctx.writeNumber('Age', ctx.zoneAge('bay'))
      } })
    `)
    const w = new SimWorld(Contacts, { version: SCENE_VERSION, packages: [pkg], parts: [
      { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
    ] })
    try {
      w.spawnBoxAt(0, 1, 0, 0.2, 0.15, 0.2, 0, 5, [1, 0, 0])
      steps(w, 5)
      expect(w.behaviorTagWrites()).toMatchObject({ Calls: 1, Count: 1 })
      w.setBehaviorInputTags({ Track: true })
      w.step()
      const age = w.behaviorTagWrites().Age as number
      steps(w, 3)
      expect(calls(w)).toBe(5)
      expect(w.behaviorTagWrites().Age).toBeGreaterThan(age)
      w.setBehaviorInputTags({ Track: false })
      steps(w, 3)
      expect(calls(w)).toBe(6)
    } finally { w.dispose() }
  })

  it.each([0, 1])('counts each skipped tick exactly once with a clock period of %s', period => {
    const w = worldWith({}, {}, `
      let calls = 0
      definePart({ params: {}, react(ctx) {
        ctx.readTag('Wake')
        ctx.writeNumber('Calls', ++calls)
        ctx.writeNumber('First', ctx.clock(${period}))
        ctx.writeNumber('Second', ctx.clock(${period}))
      } })
    `)
    try {
      let time = 0
      for (let i = 0; i < 4; i++) {
        const ticks = 2 * w.hz + i
        steps(w, ticks)
        expect(calls(w)).toBe(i + 1)
        w.setBehaviorInputTags({ Wake: i % 2 === 0 })
        w.step()
        for (let t = 0; t <= ticks; t++) {
          time += 1 / w.hz
          if (period) time %= period
        }
        expect(w.behaviorTagWrites()).toMatchObject({ First: time, Second: time, Calls: i + 2 })
      }
    } finally { w.dispose() }
  })

  it('wakes a parked numeric reader on a sign change and sleeps on an identical value', () => {
    const w = worldWith({}, {}, `
      let calls = 0
      definePart({ params: {}, react(ctx) {
        ctx.writeNumber('Calls', ++calls)
        ctx.writeNumber('Echo', ctx.readNumber('Value'))
      } })
    `)
    try {
      for (const [i, value] of [0, -0, 0].entries()) {
        w.setBehaviorInputTags({ Value: value })
        w.step()
        expect(w.behaviorTagWrites()).toMatchObject({ Calls: i + 1, Echo: value })
        w.setBehaviorInputTags({ Value: value, Other: i })
        steps(w, 2)
        expect(calls(w)).toBe(i + 1)
      }
    } finally {
      w.dispose()
    }
  })

  it('tracks the selected tag, including absence and changes of selection', () => {
    const w = worldWith({}, {}, `
      let calls = 0
      definePart({ params: {}, react(ctx) {
        ctx.writeNumber('Calls', ++calls)
        ctx.writeNumber('Value', ctx.readNumber(ctx.readText('Select') || 'A'))
        ctx.writeTag('Driven', ctx.tagDriven('A'))
      } })
    `)
    const read = (tags: Record<string, number | string>) => {
      w.setBehaviorInputTags(tags)
      w.step()
      return w.behaviorTagWrites()
    }
    try {
      expect(read({}).Calls).toBe(1)
      expect(read({ B: 4 }).Calls).toBe(1)
      expect(read({ A: 2, B: 4 })).toMatchObject({ Calls: 2, Value: 2 })
      expect(read({ Select: 'B', A: 2, B: 4 })).toMatchObject({ Calls: 3, Value: 4 })
      expect(read({ Select: 'B', B: 4 }).Calls).toBe(3)
      expect(read({ Select: 'B' })).toMatchObject({ Calls: 4, Value: 0 })
      w.setBehaviorDrivenTags(['A'])
      expect(read({ Select: 'B' })).toMatchObject({ Calls: 5, Driven: true })
    } finally {
      w.dispose()
    }
  })

  it('compares a newly selected edge to the previous step even across skipped calls', () => {
    const w = worldWith({}, {}, `
      let calls = 0
      definePart({ params: {}, react(ctx) {
        ctx.writeNumber('Calls', ++calls)
        ctx.writeTag('Rise', ctx.readTag('Enable') && ctx.rising('Bit'))
        ctx.writeTag('Fall', ctx.readTag('Enable') && ctx.falling('Bit'))
      } })
    `)
    const read = (Enable: boolean, Bit: boolean, Other = false) => {
      w.setBehaviorInputTags({ Enable, Bit, Other })
      w.step()
      return w.behaviorTagWrites()
    }
    try {
      read(false, false)
      expect(read(false, true).Calls).toBe(1)
      expect(read(true, true)).toMatchObject({ Calls: 2, Rise: false, Fall: false })
      expect(read(true, false).Fall).toBe(true)
      expect(read(true, false, true).Fall).toBe(false)
      expect(read(true, true).Rise).toBe(true)
      expect(read(true, true, true).Rise).toBe(false)
    } finally {
      w.dispose()
    }
  })

  it('reads the last step on waking after an unwatched edge and changes subscriptions', () => {
    const w = worldWith({}, {}, `
      let calls = 0
      definePart({ params: {}, react(ctx) {
        ctx.writeNumber('Calls', ++calls)
        ctx.writeTag('Rise', ctx.readTag('Enable') && ctx.rising('Bit'))
      } })
    `)
    // The audit visits even parked parts. Exercise the normal loop with no visits instead.
    const audit = waitCheck.on
    waitCheck.on = false
    try {
      w.setBehaviorInputTags({ Enable: false, Bit: false })
      steps(w, 10)
      w.setBehaviorInputTags({ Enable: false, Bit: true })
      steps(w, 5)
      expect(calls(w)).toBe(1)
      w.setBehaviorInputTags({ Enable: true, Bit: true })
      w.step()
      expect(w.behaviorTagWrites()).toMatchObject({ Calls: 2, Rise: false })
      steps(w, 5)
      w.setBehaviorInputTags({ Enable: true, Bit: false })
      steps(w, 5)
      w.setBehaviorInputTags({ Enable: true, Bit: true })
      w.step()
      expect(w.behaviorTagWrites()).toMatchObject({ Calls: 4, Rise: true })
    } finally {
      waitCheck.on = audit
      w.dispose()
    }
  })

  it('is called on its first step and then only when an input changes', () => {
    const w = worldWith()
    steps(w, 20)
    expect(calls(w)).toBe(1)
    w.setBehaviorInputTags({ Go: true })
    steps(w, 20)
    expect(calls(w)).toBe(2)
    // the same values again are not a change
    w.setBehaviorInputTags({ Go: true })
    steps(w, 5)
    expect(calls(w)).toBe(2)
    w.setBehaviorInputTags({ Go: false })
    steps(w, 5)
    expect(calls(w)).toBe(3)
    w.dispose()
  })

  it('is called on every step while it asks to be, and stops when it stops asking', () => {
    const w = worldWith({ hold: 6 })
    steps(w, 3)
    w.setBehaviorInputTags({ Go: true })
    steps(w, 60)
    // one first call, then the call that saw Go rise and one on each of the 6 steps after it
    expect(calls(w)).toBe(1 + 1 + 6)
    w.dispose()
  })

  it('keeps what it last commanded: a deck it started carries cargo while it is not called', () => {
    const w = worldWith()
    w.spawnBoxAt(-2, 1.2, 0, 0.15, 0.15, 0.15, 0, 5, [1, 1, 1])
    steps(w, 30)
    const x0 = w.frame().positions[0] ?? 0
    w.setBehaviorInputTags({ Go: true })
    steps(w, 90)
    const x1 = w.frame().positions[0] ?? 0
    expect(calls(w)).toBe(2)
    expect(x1 - x0).toBeGreaterThan(1) // 1.5 s at 1 m/s, less the start
    w.dispose()
  })

  it('may be called on any step: with every part woken every step it conveys the same', () => {
    const run = (wakeAllParts: boolean): { x: number; calls: number } => {
      const w = worldWith({}, { wakeAllParts })
      w.spawnBoxAt(-2, 1.2, 0, 0.15, 0.15, 0.15, 0, 5, [1, 1, 1])
      steps(w, 30)
      w.setBehaviorInputTags({ Go: true })
      steps(w, 90)
      const out = { x: w.frame().positions[0] ?? 0, calls: calls(w) }
      w.dispose()
      return out
    }
    const quiet = run(false)
    const woken = run(true)
    expect(woken.calls).toBe(120)
    expect(woken.x).toBe(quiet.x)
  })

  it('has step or react, not both', () => {
    const both = source.replace('react(ctx) {', 'step(ctx) {},\n  react(ctx) {')
    const r = validatePart(manifest, both)
    expect(r.ok).toBe(false)
    expect(r.diagnostics.map((d) => d.message).join(' ')).toMatch(/both step\(ctx\) and react\(ctx\)/)
    expect(validatePart(manifest, source).ok).toBe(true)
  })

  it('samples once across init and react and wakes through the zero step of a reversal', () => {
    const h = create(`definePart({
      init(ctx) { ctx.rampSpeed(2, 1, 1, 1) },
      react(ctx) {
        const speed = ctx.rampSpeed(ctx.readNumber('Speed'), 1, 1, 0.5)
        ctx.writeNumber('Actual', speed)
      }
    })`)
    try {
      const tick = (Speed: number) => {
        const result = stepDirect(h, { tags: { Speed } }, 0.25)!
        return [result.tags.Actual, result.idle === true]
      }
      expect(tick(0.5)).toEqual([0.25, false])
      expect(tick(0.5)).toEqual([0.5, true])
      expect(tick(-0.25)).toEqual([0, false])
      expect(tick(-0.25)).toEqual([-0.25, true])
    } finally { destroy(h) }
  })
})

describe('passive schedule', () => {
  afterEach(() => clearPackages())

  const inertManifest: PackageManifest = {
    id: 'test.inert', name: 'Inert', category: 'Structure',
    geometry: { kind: 'drawn', bounds: { length: 1, width: 1, top: 1 } },
  }
  const pkg = buildPackage(inertManifest, 'definePart({ step() {} })')
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'item', type: 'part', packageId: pkg.id, params: {}, position: [0, 0, 0], rotationY: 0 },
  ] }

  it('publishes an inert placement once and keeps its outputs across input changes and restore', () => {
    const world = new SimWorld(Contacts, scene, { perfParts: true })
    const audit = new SimWorld(Contacts, scene, { perfParts: true, wakeAllParts: true })
    const reference = new SimWorld(Contacts, scene, { perfParts: true, signalMode: 'reference' })
    try {
      for (const w of [world, audit, reference]) {
        w.step()
        expect(w.scriptMsByPart.has('item')).toBe(true)
        w.scriptMsByPart.clear()
        w.setBehaviorInputTags({ NewInput: true })
        w.step()
        expect(w.scriptMsByPart.has('item')).toBe(w !== world)
      }
      expect(world.frame()).toEqual(audit.frame())
      expect(world.frame()).toEqual(reference.frame())
      const point = world.captureContactTrial()!
      const copy = point.restore()
      try {
        copy.perfParts = true
        copy.step()
        world.step()
        expect(copy.scriptMsByPart.has('item')).toBe(false)
        expect(copy.stateHash()).toBe(world.stateHash())
        expect(copy.frame()).toEqual(world.frame())
      } finally {
        copy.dispose()
        point.dispose()
      }
      const edited = buildPackage(inertManifest, "definePart({ step(ctx) { ctx.writeNumber('Count', 1) } })")
      world.updateScene({ ...scene, packages: [edited] }, true)
      world.step()
      expect(world.behaviorTagWrites().Count).toBe(1)
    } finally {
      world.dispose()
      audit.dispose()
      reference.dispose()
    }
  })
})
