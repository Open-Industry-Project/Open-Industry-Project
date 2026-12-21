import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CARGO_KIND_BOX, CARGO_KIND_PALLET, CARGO_KIND_TOTE } from '../frame'
import { ConveyorSupport } from './conveyorSupport'
import { DROP_CONFIRM, FlowFactTracker, MAX_FACTS, STALL_MERGE_GAP, STALL_TIME, THROUGH_MERGE, summarizeFlowFacts } from './flowFacts'
import type { FlowBeamReading, FlowContact, FlowFact, FlowStepInput } from './flowFacts'
import { PACKAGE_FORMAT } from '../parts/partPackage'
import type { PartPackage } from '../parts/partPackage'
import { clearPackages, registerPackage } from '../parts/partRegistry'
import type { PartInstance, SdkPart } from '../types'

// The flow-fact tracker, fed by hand: each case is a short scripted motion, and each fact kind has the case that must
// not raise it beside the one that must (an accumulating stopped box, a box on the floor from the start, a pallet,
// a normal gap between boxes at an eye, a box rocking but upright).

const DT = 1 / 60
const H = 0.15 // the boxes' half size (m)
const DECK = 0.9 // the roller's conveying surface height (m)

// a straight SDK roller, 3 m along x, centred on the origin at the deck height (as conveyorSurface.test.ts builds one)
function rollerPkg(): PartPackage {
  return {
    format: PACKAGE_FORMAT,
    id: 'acme.roller',
    name: 'Acme Roller',
    conveyor: { bed: 'straight', surface: 'roller', speedParam: 'speed' },
    params: {
      length: { type: 'number', default: 3, handle: { kind: 'face', axis: 'x' } },
      width: { type: 'number', default: 0.6, handle: { kind: 'face', axis: 'z' } },
      speed: { type: 'number', default: 1 },
    },
    behavior: 'definePart({ step(){} })',
    geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [3, 0.04, 0.6] }, conveys: true }], joints: [], bounds: { length: 3, width: 0.6, top: 0.9 } },
  } as unknown as PartPackage
}
const roller = (): SdkPart => ({ id: 'r', name: 'Lane', type: 'part', packageId: 'acme.roller', position: [0, DECK, 0], rotationY: 0, params: { length: 3, width: 0.6, speed: 1 } }) as unknown as SdkPart
const eye = (): PartInstance => ({ id: 'eye', name: 'Eye 1', type: 'part', packageId: 'acme.eye', position: [1, 1, 0.4], rotationY: 0, params: {} }) as unknown as PartInstance

interface Body {
  id: number
  partId?: string
  pos: [number, number, number]
  quat?: [number, number, number, number]
  kind?: number
}
interface Step {
  bodies: Body[]
  activeRows?: FlowStepInput['activeRows']
  held?: number[]
  speed?: number
  beam?: FlowBeamReading
  /** the body the beam is blocked by, as the sim would find it */
  target?: number
  tags?: Record<string, boolean>
  /** what each body touches besides its conveyor's decks, the floor and cargo, as the sim would find it */
  touching?: Record<number, FlowContact[]>
}

/** feed `steps` to the tracker, one per DT from `t0`; returns the time after the last */
function feed(tr: FlowFactTracker, steps: Step[], t0 = 0): number {
  let t = t0
  for (const s of steps) {
    const poses: number[] = []
    for (const b of s.bodies) poses.push(...b.pos, ...(b.quat ?? [0, 0, 0, 1]))
    const input: FlowStepInput = {
      t,
      count: s.bodies.length,
      activeRows: s.activeRows,
      bodies: s.bodies.map((b) => ({ id: b.id, hx: H, hy: H, hz: H, kind: b.kind ?? CARGO_KIND_BOX, partId: b.partId ?? null })),
      poses,
      isHeld: (id) => s.held?.includes(id) ?? false,
      speeds: new Map([['r', s.speed ?? 1]]),
      ...(s.touching ? { touching: (id: number) => s.touching![id] ?? [] } : {}),
      ...(s.beam
        ? {
            beamRows: new Map([['eye', {
              beamHits: { beam: s.beam },
              beamBoxes: s.target === undefined ? undefined : { beam: { id: s.target } },
              tags: { ...(s.tags ?? {}) },
            }]]),
            beamPoint: () => [1, 1, 0] as [number, number, number],
          }
        : {}),
    }
    tr.step(input)
    t += DT
  }
  return t
}

const repeat = (n: number, f: (i: number) => Step): Step[] => Array.from({ length: n }, (_, i) => f(i))
/** a quaternion turning by `deg` about x */
const tilt = (deg: number): [number, number, number, number] => {
  const h = (deg * Math.PI) / 360
  return [Math.sin(h), 0, 0, Math.cos(h)]
}
const kinds = (tr: FlowFactTracker): string[] => tr.facts().map((f) => f.kind)

/** a box resting on the roller for `rest` s, then falling to the floor at gravity and lying there for `after` s */
function fallOff(id: number, rest: number, after: number): Step[] {
  const steps: Step[] = repeat(Math.round(rest / DT), () => ({ bodies: [{ id, pos: [1.4, DECK + H, 0] }] }))
  let y = DECK + H
  let v = 0
  while (y > H) {
    v += 9.81 * DT
    y = Math.max(H, y - v * DT)
    steps.push({ bodies: [{ id, pos: [1.8, y, 0] }] })
  }
  steps.push(...repeat(Math.round(after / DT), () => ({ bodies: [{ id, pos: [1.8, H, 0] }] })))
  return steps
}

beforeEach(() => registerPackage(rollerPkg()))
afterEach(() => clearPackages())

it('keeps support samples, beam gaps, stall timing and drops across repeated fixed-line frames', () => {
  function run(reuse: boolean) {
    const active = { key: {}, rows: [] }
    const tr = new FlowFactTracker([roller()])
    const rest: Body = { id: 1, pos: [1.4, DECK + H, 0] }
    const second: Body = { id: 2, pos: [-1, DECK + H, 0] }
    const dwell = (duration: number, speed: number, start = 0) => feed(tr, repeat(duration, i => ({
      bodies: start || i > 3 ? [rest, second] : [rest],
      activeRows: reuse && i > 0 && (start > 0 || i !== 4) ? active : undefined,
      speed, beam: { hit: i !== 100, distance: 0.4 }, target: 1, tags: { Present: i !== 100 },
    })), start)
    const stopped = dwell(263, 0)
    const { motion } = tr.fixedLineHistory()
    expect(motion.byteLength).toBeGreaterThan(0)
    const running = dwell(195, 1, stopped)
    const again = dwell(157, 0, running)
    const end = feed(tr, fallOff(1, 0, 0.5), again)
    tr.finish(end)
    return { motion, facts: tr.facts() }
  }
  const result = run(true)
  expect(result.facts.map(f => f.kind)).toEqual(expect.arrayContaining(['dropped', 'stalled', 'flicker']))
  expect(result).toEqual(run(false))
})

it('keeps support trails and stall deadlines through level travel, a missed sample, a grip and a fall', () => {
  const run = (reuse: boolean) => {
    const tracker = new FlowFactTracker([roller()])
    const bodies = Array.from({ length: 4 }, (_, i) =>
      ({ id: i + 1, hx: H, hy: H, hz: H, kind: CARGO_KIND_BOX, partId: null }))
    const slots = new Uint32Array([2, 0, 3, 1])
    const poses = Float32Array.from(bodies.flatMap(() => [0, DECK + H, 0, 0, 0, 0, 1]))
    const changes = { revision: 0, full: true, rows: new Uint32Array(0), length: 0 }
    const contacts: [number, number][] = []
    const history = []
    for (let tick = 0; tick < 240; tick++) {
      changes.revision += tick === 37 ? 2 : 1
      for (let i = 0; i < bodies.length; i++) {
        poses[7 * i] = -1 + (i === 0 ? Math.min(tick, 12) : tick) * 0.022
      }
      if (tick === 37) poses[8] = DECK + H + 0.01
      if (tick === 70) poses.set(tilt(85), 17)
      if (tick === 112) poses[22] = H
      tracker.step({
        t: tick * DT, count: bodies.length, bodies, slots, poses, changes,
        horizontal: reuse && tick > 0 && tick !== 70 && tick !== 112,
        isHeld: tick === 48 ? id => id === 2 : undefined,
        speeds: new Map([['r', 1]]),
        touching: id => { contacts.push([tick, id]); return [] },
      })
      if ([10, 21, 38, 49, 105].includes(tick)) {
        const { bodies, motion } = tracker.fixedLineHistory()
        history.push({ bodies, motion })
      }
    }
    tracker.finish()
    return { facts: tracker.facts(), contacts, history }
  }
  const result = run(true)
  expect(result).toEqual(run(false))
  expect(result.facts.map(f => f.kind)).toEqual(expect.arrayContaining(['dropped', 'tipped', 'stalled']))
  expect(result.contacts).toHaveLength(1)
})

it('samples each stalled row at its deadline across holds, slot reuse and conveyor restarts', () => {
  function run(reuse: boolean) {
    const tracker = new FlowFactTracker([roller()])
    tracker.breakpoints = { kinds: ['stalled'], stallSeconds: 1.2 }
    const active = { key: {}, rows: [] }
    const bodies = Array.from({ length: 200 }, (_, i) =>
      ({ id: i + 1, hx: H, hy: H, hz: H, kind: CARGO_KIND_BOX, partId: null }))
    const slots = Uint32Array.from(bodies, (_, i) => bodies.length - i - 1)
    const poses = Float32Array.from(bodies.flatMap(() => [0, DECK + H, 0, 0, 0, 0, 1]))
    const touches: [number, number][] = []
    const pauses: number[] = []
    for (let tick = 0; tick < 340; tick++) {
      if (tick === 55) bodies[0] = { ...bodies[0]!, id: 201 }
      if (tick === 235) bodies.pop()
      const altered = tick === 0 || tick === 40 || tick === 41 || tick === 123 || tick === 192
      tracker.step({
        t: tick * DT, count: bodies.length, bodies, slots, poses,
        activeRows: reuse && !altered ? active : undefined,
        removedIds: tick === 55 ? [1] : tick === 235 ? [200] : undefined,
        isHeld: id => tick === 40 && id === 20,
        speeds: new Map([['r', tick < 123 ? 1 : tick < 192 ? 0 : -2]]),
        touching: id => {
          touches.push([tick, id])
          return [{ part: 'stop', link: String(tick) }]
        },
      })
      if (tracker.takeBreakpoint()) pauses.push(tick)
    }
    tracker.finish()
    return { facts: tracker.facts(), touches, pauses }
  }
  const result = run(true)
  expect(result).toEqual(run(false))
  expect(result.pauses).toHaveLength(2)
  expect(new Set(result.touches.map(([tick]) => tick)).size).toBeGreaterThan(4)
  expect(result.touches.some(([, id]) => id === 1)).toBe(false)
})

it('matches floor drops by product and last conveyor independently', () => {
  for (const [part, productId, expected] of [
    [undefined, undefined, true], ['r', 'oip.box', true], ['r', 'oip.pallet', false], ['other', 'oip.box', false],
  ] as const) {
    const tracker = new FlowFactTracker([roller()])
    tracker.breakpoints = { kinds: [], stallSeconds: 3, repeats: [{ kind: 'dropped', anyLink: true, part, productId }] }
    feed(tracker, fallOff(1, 0.25, 0.5))
    expect(tracker.facts()[0]).toMatchObject({ kind: 'dropped', part: 'r', product: 'oip.box' })
    expect(!!tracker.takeBreakpoint()).toBe(expected)
  }
})

describe('conveyor support', () => {
  it('checks exact footprints across negative cell boundaries and chooses the closest height', () => {
    const lower: SdkPart = { ...roller(), position: [-4.2, DECK, -4.1], rotationY: Math.PI / 2 }
    const higher: SdkPart = { ...lower, id: 'upper', position: [-4.2, DECK + 0.04, -4.1] }
    const decks = new ConveyorSupport([lower, higher])
    expect(decks.under(-4.2, -3, DECK + 0.03, 0.06)).toBe('upper')
    expect(decks.under(-4.2, -3, DECK, 0.06)).toBe('r')
    expect(decks.under(-4.2, -3, DECK + 1, 0.06)).toBeNull()
    expect(decks.under(-3.7, -4, DECK, 0.06)).toBeNull()
  })

  it('breaks ties in scene order even when a long deck spans too many cells to index', () => {
    const short = roller()
    const long = { ...short, id: 'long', params: { ...short.params, length: 200 } }
    const decks = new ConveyorSupport([long, short])
    expect(decks.under(95, 0, DECK, 0.06)).toBe('long')
    expect(decks.under(0, 0, DECK, 0.06)).toBe('long')
    expect(new ConveyorSupport([short, long]).under(0, 0, DECK, 0.06)).toBe('r')
  })

  it('uses the new layout for stall reports after a live edit', () => {
    const tracker = new FlowFactTracker([{ ...roller(), position: [40, DECK, 0] }])
    tracker.setParts([roller()])
    feed(tracker, repeat(120, () => ({ bodies: [{ id: 1, pos: [0, DECK + H, 0] }] })))
    expect(tracker.facts()).toMatchObject([{ kind: 'stalled', part: 'r' }])
  })
})

describe('stationary cargo rows', () => {
  it('discards an origin when the outlet took the box before its first sample', () => {
    const tracker = new FlowFactTracker([])
    tracker.noteOrigin(1, 'feed')
    tracker.step({ t: 0, count: 0, bodies: [], poses: [], removedIds: [1] })
    // Reuse the number to make a retained origin observable.
    feed(tracker, [{ bodies: [{ id: 1, pos: [0, 1, 0] }] }], DT)
    tracker.lost(1, 2 * DT, 0, -1, 0, null)
    expect(tracker.facts()[0]).toMatchObject({ kind: 'lost', cargo: 1 })
    expect(tracker.facts()[0]?.part).toBeUndefined()
  })

  it('reads only moved and pending rows, keeping their order through a drop and a stall', () => {
    const tracker = new FlowFactTracker([roller()])
    const bodies = [4, 0, 6, 8].map((_, i) => ({ id: i + 1, partId: null, hx: H, hy: H, hz: H, kind: CARGO_KIND_BOX }))
    const poses = new Float32Array([4, 0, 6, 8].flatMap(x => [x, DECK + H, 0, 0, 0, 0, 1]))
    const reads: number[] = []
    const observed = bodies.slice()
    bodies.forEach((body, i) => Object.defineProperty(observed, i, { get() { reads.push(i); return body } }))
    let revision = 0
    const speeds = new Map([['r', 1]])
    function step(...moved: number[]) {
      reads.length = 0
      const changes = { revision: ++revision, rows: Uint32Array.from(moved), length: moved.length, full: revision === 1 }
      tracker.step({ t: revision * DT, count: bodies.length, bodies: observed, poses, speeds, changes })
      return reads
    }
    for (let i = 0; i < 90; i++) step()
    expect(step()).toEqual([1])
    poses[1] = H
    poses.set(tilt(85), 24)
    expect(step(0, 1, 3)).toEqual([0, 1, 3])
    for (let i = 0; i < 90; i++) step()
    expect(step()).toEqual([1])
    expect(kinds(tracker)).toEqual(expect.arrayContaining(['dropped', 'stalled', 'tipped']))
  })

  it('checks sleeping bodies again after missing a snapshot', () => {
    const tracker = new FlowFactTracker([])
    const bodies = [{ id: 1, partId: null, hx: H, hy: H, hz: H, kind: CARGO_KIND_BOX }]
    const poses = new Float32Array([0, 1, 0, 0, 0, 0, 1])
    const rows = new Uint32Array(0)
    const step = (revision: number) => tracker.step({
      t: revision * DT, count: 1, bodies, poses, changes: { revision, full: revision === 1, length: 0, rows },
    })
    for (let i = 1; i <= 60; i++) step(i)
    poses.set(tilt(85), 3)
    step(62)
    expect(kinds(tracker)).toEqual(['tipped'])
  })

  it('matches a full scan across sleep, adoption, replacement, removal and a pending drop', () => {
    const run = (packed: boolean) => {
      const tracker = new FlowFactTracker([roller()])
      const box = (id: number, partId: string | null = null) => ({ id, partId, hx: H, hy: H, hz: H, kind: CARGO_KIND_BOX })
      const bodies = [box(1), box(2), box(3)]
      const poses = new Float32Array([0, 3, 6].flatMap((x) => [x, DECK + H, 0, 0, 0, 0, 1]))
      let t = 0
      let revision = 0
      const step = (ticks: number, moved?: number, removedIds?: number[]) => {
        for (let i = 0; i < ticks; i++) {
          const rows = new Uint32Array(i === 0 && moved !== undefined ? [moved] : [])
          const changes = { revision: ++revision, rows, length: rows.length, full: i === 0 && moved === undefined }
          tracker.step({ t, count: bodies.length, bodies, poses, speeds: new Map([['r', 1]]), ...(packed ? { changes, removedIds: i === 0 ? removedIds : undefined } : {}) })
          t += DT
        }
      }
      step(Math.ceil((STALL_TIME + 1) / DT))
      bodies[1] = box(2, 'adopted')
      bodies[2] = box(4)
      step(30)
      poses.set(tilt(85), 17)
      step(1, 2)
      bodies.shift()
      poses.copyWithin(0, 7)
      step(30)
      poses[1] = H
      step(30, 0)
      tracker.finish()
      return tracker.facts()
    }
    const facts = run(true)
    expect(facts).toEqual(run(false))
    expect(facts).toContainEqual(expect.objectContaining({ kind: 'stalled', cargo: 1 }))
    expect(facts).toContainEqual(expect.objectContaining({ kind: 'tipped', cargo: 4 }))
    expect(facts).toContainEqual(expect.objectContaining({ kind: 'dropped', cargo: 2, cargoPart: 'adopted' }))
  })
})

describe('dropped', () => {
  it('a box that falls off a conveyor to the floor, naming the conveyor and the height it fell from', () => {
    const tr = new FlowFactTracker([roller()])
    feed(tr, fallOff(1, 0.5, 0.5))
    const f = tr.facts()
    expect(f.map((x) => x.kind)).toEqual(['dropped'])
    expect(f[0]!.part).toBe('r')
    expect(f[0]!.cargo).toBe(1)
    expect(f[0]!.from).toBeCloseTo(DECK, 1)
    expect(f[0]!.message).toContain("'Lane' (r)")
  })

  it('not a box that starts on the floor, nor one that is only ever on it', () => {
    const tr = new FlowFactTracker([roller()])
    feed(tr, repeat(120, (i) => ({ bodies: [{ id: 1, pos: [3 + i * 0.01, H, 2] }] })))
    expect(tr.facts()).toEqual([])
  })

  it('not a pallet', () => {
    const tr = new FlowFactTracker([roller()])
    feed(tr, fallOff(1, 0.5, 0.5).map((s) => ({ bodies: s.bodies.map((b) => ({ ...b, kind: CARGO_KIND_PALLET })) })))
    expect(tr.facts()).toEqual([])
  })

  it('not a box a holder sets down on the floor', () => {
    const tr = new FlowFactTracker([roller()])
    // held from the conveyor down to just above the floor, then let go
    const carried = repeat(60, (i) => ({ bodies: [{ id: 1, pos: [1.6, DECK + H - (i / 59) * (DECK - 0.01), 0] as [number, number, number] }], held: [1] }))
    feed(tr, [...repeat(30, () => ({ bodies: [{ id: 1, pos: [1.6, DECK + H, 0] as [number, number, number] }] })), ...carried, ...repeat(60, () => ({ bodies: [{ id: 1, pos: [1.6, H, 0] as [number, number, number] }] }))])
    expect(tr.facts()).toEqual([])
  })

  it('not a box a sink on the floor takes as it lands', () => {
    const tr = new FlowFactTracker([roller()])
    const steps = fallOff(1, 0.5, DROP_CONFIRM / 2)
    feed(tr, [...steps, ...repeat(30, () => ({ bodies: [] }))])
    expect(tr.facts()).toEqual([])
  })
})

describe('lost', () => {
  it('a body culled below the world is lost, not dropped, and names what it was last on', () => {
    const tr = new FlowFactTracker([roller()])
    // falls past the floor's level (off the ground's edge) and on down
    const steps: Step[] = repeat(30, () => ({ bodies: [{ id: 1, pos: [1.4, DECK + H, 0] }] }))
    let y = DECK + H
    let v = 0
    while (y > -5) {
      v += 9.81 * DT
      y -= v * DT
      steps.push({ bodies: [{ id: 1, pos: [1.8, y, 0] }] })
    }
    const t = feed(tr, steps)
    tr.lost(1, t, 1.8, y, 0, null)
    expect(kinds(tr)).toEqual(['lost'])
    expect(tr.facts()[0]!.part).toBe('r')
    expect(tr.facts()[0]!.message).toMatch(/^box 1 fell off the world/)
  })

  it('names a lost tote a tote, and a body it never saw cargo', () => {
    const tr = new FlowFactTracker([roller()])
    const t = feed(tr, repeat(10, () => ({ bodies: [{ id: 1, pos: [1.4, DECK + H, 0], kind: CARGO_KIND_TOTE }] })))
    tr.lost(1, t, 1.4, -5, 0, null)
    tr.lost(9, t, 1.4, -5, 0, null)
    expect(tr.facts().map((f) => f.message.split(' fell')[0])).toEqual(['tote 1', 'cargo 9'])
  })
})

describe('tipped', () => {
  it('detects rotation from yaw to tilt at the same position and angle off the conveyor', () => {
    const tr = new FlowFactTracker([])
    const q = Math.SQRT1_2
    const at = (quat: Body['quat']): Step => ({ bodies: [{ id: 1, pos: [2, DECK + H, 0], quat }] })
    feed(tr, [...repeat(24, () => at([0, q, 0, q])), at([q, 0, 0, q])])
    expect(kinds(tr)).toEqual(['tipped'])
  })

  it('a box whose up axis passes 40 degrees, once, and again only after it rights itself', () => {
    const tr = new FlowFactTracker([roller()])
    // (the roller stopped: a box that sits still on a running one is a stall, which is not this case)
    const at = (deg: number): Step => ({ bodies: [{ id: 1, pos: [0, DECK + H, 0], quat: tilt(deg) }], speed: 0 })
    feed(tr, [...repeat(10, () => at(0)), ...repeat(20, (i) => at(i * 4)), ...repeat(20, () => at(80)), ...repeat(20, () => at(0)), ...repeat(10, () => at(90))])
    expect(kinds(tr)).toEqual(['tipped', 'tipped'])
    expect(tr.facts()[0]!.angle).toBeGreaterThan(40)
    expect(tr.facts()[0]!.part).toBe('r')
  })

  it('not a box rocking but right side up, nor one that starts on its side', () => {
    const tr = new FlowFactTracker([roller()])
    feed(tr, repeat(240, (i) => ({ bodies: [{ id: 1, pos: [0, DECK + H, 0], quat: tilt(25 * Math.sin(i / 5)) }, { id: 2, pos: [1, DECK + H, 0], quat: tilt(90) }], speed: 0 })))
    expect(tr.facts()).toEqual([])
  })
})

describe('stalled', () => {
  it('restores the active episode on either side of its pause', () => {
    const tracker = new FlowFactTracker([roller()])
    tracker.breakpoints = { kinds: ['stalled'], stallSeconds: 2 }
    feed(tracker, repeat(180, () => ({ bodies: [{ id: 1, pos: [0.5, DECK + H, 0] }] })))
    const ready = tracker.fixedLineHistory()
    expect(tracker.takeBreakpoint()?.kind).toBe('stalled')
    const consumed = tracker.fixedLineHistory()
    for (const saved of [ready, consumed, ready]) {
      const copy = new FlowFactTracker([roller()])
      copy.restoreFixedLineHistory(saved)
      expect(copy.takeBreakpoint()).toBe(saved === ready ? copy.facts()[0] : undefined)
      expect(copy.takeBreakpoint()).toBeUndefined()
    }
  })

  it('names a stalled case from its scene part, independent of its physics id', () => {
    const tr = new FlowFactTracker([roller(), { ...eye(), id: 'case_part', name: 'Case 2' }])
    tr.breakpoints = { kinds: ['stalled'], stallSeconds: 2 }
    feed(tr, repeat(180, () => ({ bodies: [{ id: 47, partId: 'case_part', pos: [0.5, DECK + H, 0] as [number, number, number] }] })))
    expect(tr.takeBreakpoint()).toMatchObject({ cargo: 47, cargoPart: 'case_part', cargoName: 'Case 2' })
    expect(tr.facts()[0]!.message).toMatch(/^Case 2 sat still on 'Lane'/)
  })

  it('retains stalls on an ignored conveyor without firing a general or repeat breakpoint', () => {
    const tr = new FlowFactTracker([roller()])
    const rule = { kind: 'stalled' as const, part: 'r' }
    tr.breakpoints = { kinds: ['stalled'], repeats: [rule], stallSeconds: 2, ignored: [rule] }
    feed(tr, repeat(180, () => ({ bodies: [{ id: 1, pos: [0.5, DECK + H, 0] as [number, number, number] }] })))
    expect(tr.takeBreakpoint()).toBeUndefined()
    expect(tr.facts()[0]).toMatchObject(rule)
  })

  it('breaks once per active episode at the requested duration, never during the merge gap', () => {
    const still = repeat(90, () => ({ bodies: [{ id: 1, pos: [0.5, DECK + H, 0] as [number, number, number] }] }))
    for (const held of [true, false]) {
      const tr = new FlowFactTracker([roller()])
      tr.breakpoints = { kinds: ['stalled'], stallSeconds: 2 }
      const t = feed(tr, still)
      expect(tr.takeBreakpoint()).toBeUndefined()
      feed(tr, held ? still : repeat(60, () => ({ bodies: [] })), t)
      expect(tr.takeBreakpoint()?.kind).toBe(held ? 'stalled' : undefined)
      expect(tr.takeBreakpoint()).toBeUndefined()
    }
  })

  it('a box still on a running conveyor: one fact from when it stopped, with its duration once it moves', () => {
    const tr = new FlowFactTracker([roller()])
    const still = repeat(180, () => ({ bodies: [{ id: 1, pos: [0.5, DECK + H, 0] as [number, number, number] }] }))
    const moving = repeat(60, (i) => ({ bodies: [{ id: 1, pos: [0.5 + (i + 1) * 0.02, DECK + H, 0] as [number, number, number] }] }))
    feed(tr, [...still, ...moving])
    tr.finish()
    const f = tr.facts()
    expect(f.map((x) => x.kind)).toEqual(['stalled'])
    expect(f[0]!.part).toBe('r')
    expect(f[0]!.t).toBeLessThan(0.3)
    expect(f[0]!.duration).toBeCloseTo(3, 0)
    expect(f[0]!.ongoing).toBeUndefined()
  })

  it('names the solids the stalled boxes rest against, once each, as ids in the fact and names in the message', () => {
    const tr = new FlowFactTracker([roller(), eye()])
    const lip: FlowContact = { part: 'eye', link: 'COL_Lip' }
    feed(tr, repeat(180, () => ({ bodies: [{ id: 1, pos: [0.5, DECK + H, 0] }, { id: 2, pos: [0.85, DECK + H, 0] }], touching: { 1: [lip], 2: [lip, { part: 'eye' }] } })))
    tr.finish()
    const [f] = tr.facts()
    expect(f!.kind).toBe('stalled')
    expect(f!.against).toEqual(['eye (COL_Lip)', 'eye'])
    expect(f!.message).toContain("against 'Eye 1' (eye) link 'COL_Lip', 'Eye 1' (eye)")
  })

  it('a stall against nothing but its own conveyor names nothing', () => {
    const tr = new FlowFactTracker([roller()])
    feed(tr, repeat(180, () => ({ bodies: [{ id: 1, pos: [0.5, DECK + H, 0] }], touching: {} })))
    tr.finish()
    const [f] = tr.facts()
    expect(f!.against).toBeUndefined()
    expect(f!.message).not.toContain('against')
  })

  it('not a box held still on a stopped conveyor (an accumulating line holding product)', () => {
    const tr = new FlowFactTracker([roller()])
    feed(tr, repeat(300, () => ({ bodies: [{ id: 1, pos: [0.5, DECK + H, 0] }, { id: 2, pos: [0.85, DECK + H, 0] }], speed: 0 })))
    tr.finish()
    expect(tr.facts()).toEqual([])
  })

  it('not a box still for less than the stall time, nor one riding the belt', () => {
    const tr = new FlowFactTracker([roller()])
    const pause = repeat(Math.round((STALL_TIME * 0.8) / DT), () => ({ bodies: [{ id: 1, pos: [0.5, DECK + H, 0] as [number, number, number] }] }))
    const ride = repeat(120, (i) => ({ bodies: [{ id: 1, pos: [0.5 + i * 0.01, DECK + H, 0] as [number, number, number] }] }))
    feed(tr, [...pause, ...ride])
    tr.finish()
    expect(tr.facts()).toEqual([])
  })

  it("boxes backing up one after another on one conveyor are one fact, counting them, and a run that ends with them still there says so", () => {
    const tr = new FlowFactTracker([roller()])
    // three boxes arrive at a stop 0.5 s apart and stay
    const steps = repeat(300, (i) => {
      const bodies: Body[] = []
      for (let k = 0; k < 3; k++) {
        const arrive = 30 * k
        bodies.push({ id: k + 1, pos: [1.2 - k * 0.32 - (i < arrive ? (arrive - i) * 0.02 : 0), DECK + H, 0] })
      }
      return { bodies }
    })
    feed(tr, steps)
    tr.finish()
    const f = tr.facts()
    expect(f.map((x) => x.kind)).toEqual(['stalled'])
    expect(f[0]!.boxes).toBe(3)
    expect(f[0]!.ongoing).toBe(true)
  })

  it('a conveyor that holds a box again after a long gap is a second fact', () => {
    const tr = new FlowFactTracker([roller()])
    const still = (n: number): Step[] => repeat(n, () => ({ bodies: [{ id: 1, pos: [0.5, DECK + H, 0] as [number, number, number] }] }))
    const gone = repeat(Math.round((STALL_MERGE_GAP + 0.5) / DT), () => ({ bodies: [] as Body[] }))
    feed(tr, [...still(120), ...gone, ...still(120).map((s) => ({ bodies: [{ ...s.bodies[0]!, id: 2 }] }))])
    tr.finish()
    expect(kinds(tr)).toEqual(['stalled', 'stalled'])
  })
})

describe('flicker', () => {
  const box = (id: number): Body => ({ id, pos: [1, DECK + H, 0] })
  const blocked = (id: number, n: number): Step[] => repeat(n, () => ({ bodies: [box(id)], beam: { hit: true, distance: 0.3 }, target: id, tags: { Eye: true } }))
  const clear = (n: number, bodies: Body[] = [box(1)]): Step[] => repeat(n, () => ({ bodies, beam: { hit: false, distance: 1 }, tags: { Eye: false } }))

  it('restores a pending pause and undrained updates as references to the same merging fact', () => {
    const tracker = new FlowFactTracker([eye()])
    tracker.breakpoints = { kinds: ['flicker'], stallSeconds: 3 }
    tracker.failed('robot', 0, [0, 0, 0], 'missed')
    tracker.drain()
    const t = feed(tracker, [...blocked(1, 10), ...clear(2), ...blocked(1, 10)])
    const saved = tracker.fixedLineHistory()
    expect(tracker.takeBreakpoint()?.kind).toBe('flicker')
    expect(tracker.drain()).toHaveLength(1)
    const drained = tracker.fixedLineHistory()
    for (const merge of [true, false]) {
      const branch = new FlowFactTracker([eye()])
      branch.restoreFixedLineHistory(saved)
      if (merge) feed(branch, [...clear(2), ...blocked(1, 2)], t)
      const flicker = branch.facts()[1]!
      expect(flicker.count).toBe(merge ? 2 : undefined)
      expect(branch.takeBreakpoint()).toBe(flicker)
      expect(branch.takeBreakpoint()).toBeUndefined()
      expect(branch.drain()).toEqual([flicker])
      expect(branch.drain()).toEqual([])
    }
    const copy = new FlowFactTracker([eye()])
    copy.restoreFixedLineHistory(drained)
    expect(copy.takeBreakpoint()).toBeUndefined()
    expect(copy.drain()).toEqual([])
  })

  it('restores open beam gaps, shared stall reports and merged flickers independently', () => {
    const make = () => new FlowFactTracker([roller(), eye()])
    const tracker = make()
    const gap = feed(tracker, [...blocked(1, 50), ...clear(2)])
    const before = tracker.fixedLineHistory()
    const branch = make()
    branch.restoreFixedLineHistory(before)
    const elapsed = feed(branch, blocked(1, 30), gap)
    feed(tracker, blocked(1, 30), gap)
    expect(kinds(branch)).toEqual(['flicker', 'stalled'])
    expect(branch.facts()).toEqual(tracker.facts())
    const active = tracker.fixedLineHistory()
    const more = [...clear(2), ...blocked(1, 3), ...clear(160, [])]
    feed(tracker, more, elapsed)
    expect(tracker.facts()[0]!.count).toBe(2)
    expect(tracker.facts()[1]!.duration).toBeGreaterThan(1)
    for (let i = 0; i < 2; i++) {
      const fresh = make()
      fresh.restoreFixedLineHistory(active)
      expect(fresh.facts()).toEqual(branch.facts())
      feed(fresh, more, elapsed)
      expect(fresh.facts()).toEqual(tracker.facts())
    }
    expect(branch.facts()[1]!.duration).toBeUndefined()
    expect(branch.facts()[0]!.count).toBeUndefined()
  })

  it('expires independent clear gaps on a sensor without polling unchanged readings', () => {
    const tracker = new FlowFactTracker([eye()])
    let reads = 0
    const step = (t: number, a: boolean, b: boolean, changed = true) => {
      const links = {
        get a() { reads++; return { hit: a, distance: 1 } },
        b: { hit: b, distance: 1 },
      }
      tracker.step({
        t, count: 0, bodies: [], poses: new Float32Array(),
        beamRows: new Map([['eye', { beamHits: links, tags: { A: a, B: b } }]]),
        beamParts: changed ? [{ partId: 'eye', beamHits: links, tags: { A: a, B: b } }] : [],
      })
    }
    step(0, true, true)
    step(0.01, false, true)
    step(0.06, false, false)
    const before = reads
    step(0.08, false, false, false)
    expect(reads).toBe(before)
    step(0.12, false, false, false)
    expect(reads).toBeGreaterThan(before)
    step(0.14, true, true)
    expect(tracker.facts().map(f => f.link)).toEqual(['b'])
  })

  it('scopes a flicker ignore rule to the beam, sensor or entire kind', () => {
    for (const [part, link, suppressed] of [
      ['eye', 'beam', true], ['eye', 'other', false], ['eye', undefined, true],
      ['other', undefined, false], [undefined, undefined, true],
    ] as const) {
      const tr = new FlowFactTracker([roller(), eye()])
      tr.breakpoints = { kinds: ['flicker'], stallSeconds: 3, ignored: [{ kind: 'flicker', part, link }] }
      feed(tr, [...blocked(1, 30), ...clear(3), ...blocked(1, 30)])
      expect(tr.takeBreakpoint()?.kind).toBe(suppressed ? undefined : 'flicker')
      expect(kinds(tr)).toEqual(['flicker'])
    }
  })

  it('a beam clear for under 100 ms between two blocked periods by the same box, naming the tag that toggled', () => {
    const tr = new FlowFactTracker([roller(), eye()])
    feed(tr, [...blocked(1, 30), ...clear(3), ...blocked(1, 30)])
    const f = tr.facts()
    expect(f.map((x) => x.kind)).toEqual(['flicker'])
    expect(f[0]).toMatchObject({ part: 'eye', link: 'beam', cargo: 1, tags: ['Eye'] })
    expect(f[0]!.gap).toBeCloseTo(3 * DT, 3)
    expect(f[0]!.message).toContain("'Eye 1' (eye)")
  })

  it('not a short gap between two different boxes, nor a real gap', () => {
    const tr = new FlowFactTracker([roller(), eye()])
    feed(tr, [...blocked(1, 30), ...clear(3), ...blocked(2, 30), ...clear(30, []), ...blocked(3, 30)])
    expect(tr.facts()).toEqual([])
  })

  it('keeps the last blocker across a checkpoint even when it has left the scene', () => {
    const tracker = new FlowFactTracker([eye()])
    const t = feed(tracker, [...blocked(1, 2), ...blocked(2, 1)])
    const checkpoint = tracker.fixedLineHistory()
    for (const id of [1, 2]) {
      const branch = new FlowFactTracker([eye()])
      branch.restoreFixedLineHistory(checkpoint)
      feed(branch, [...clear(2, []), ...blocked(id, 1)], t)
      expect(branch.facts().map(f => f.cargo)).toEqual(id === 2 ? [2] : [])
    }
  })

  it('repeats on one beam close together are one record, counted', () => {
    const tr = new FlowFactTracker([roller(), eye()])
    feed(tr, [...blocked(1, 10), ...clear(2), ...blocked(1, 10), ...clear(2), ...blocked(1, 10), ...clear(1), ...blocked(1, 10)])
    expect(kinds(tr)).toEqual(['flicker'])
    expect(tr.facts()[0]!.count).toBe(3)
  })
})

describe('the record', () => {
  it('is deterministic: the same steps give the same facts', () => {
    const run = (): FlowFact[] => {
      const tr = new FlowFactTracker([roller(), eye()])
      const t = feed(tr, fallOff(1, 0.5, 0.5))
      feed(tr, repeat(120, () => ({ bodies: [{ id: 2, pos: [0.5, DECK + H, 0] }] })), t)
      tr.finish()
      return [...tr.facts()]
    }
    expect(JSON.stringify(run())).toBe(JSON.stringify(run()))
  })

  it('drain hands each new or updated fact once, and a stall twice: when it starts and when it ends', () => {
    const tr = new FlowFactTracker([roller()])
    feed(tr, repeat(120, () => ({ bodies: [{ id: 1, pos: [0.5, DECK + H, 0] }] })))
    const first = tr.drain()
    expect(first.map((f) => [f.kind, f.duration])).toEqual([['stalled', undefined]])
    expect(tr.drain()).toEqual([])
    tr.finish()
    const second = tr.drain()
    expect(second.map((f) => [f.id, f.ongoing])).toEqual([[first[0]!.id, true]])
  })

  it('keeps at most MAX_FACTS and counts the rest', () => {
    const tr = new FlowFactTracker([])
    const n = MAX_FACTS + 25
    const row = (deg: number): Step => ({ bodies: Array.from({ length: n }, (_, i) => ({ id: i + 1, pos: [i, 5, 0] as [number, number, number], quat: tilt(deg) })), held: [] })
    feed(tr, [row(0), row(80)])
    expect(tr.facts().length).toBe(MAX_FACTS)
    expect(tr.overflow).toBe(25)
    expect(summarizeFlowFacts(tr.facts(), tr.overflow)).toBe(`${MAX_FACTS} tipped, 25 more not kept`)
  })
})

describe('through: a driven body inside another part', () => {
  const hit = (depth: number, link = 'arm') => ({ part: 'rb', link, against: { part: 'belt', link: 'guard' }, depth, at: [1, 1, 1] })

  it('opens one record per pair, keeps the deepest, and closes it with its duration', () => {
    const tr = new FlowFactTracker([])
    tr.through(1, [hit(0.01)])
    tr.through(1 + DT, [hit(0.03)])
    tr.through(1 + 2 * DT, [hit(0.02)])
    tr.through(1.5, [])
    const facts = tr.facts()
    expect(facts).toHaveLength(1)
    expect(facts[0]).toMatchObject({ kind: 'through', t: 1, part: 'rb', link: 'arm', against: ['belt (guard)'], depth: 0.03, duration: 0.5 })
    expect(facts[0]!.message).toContain("link 'arm' passed through")
  })

  it('names a held load by its cargo, and the floor', () => {
    const tr = new FlowFactTracker([])
    tr.through(2, [{ part: 'rb', cargo: 7, against: {}, depth: 0.02, at: [0, 0, 0] }])
    tr.finish(3)
    const f = tr.facts()[0]!
    expect(f).toMatchObject({ cargo: 7, against: ['floor'], ongoing: true, duration: 1 })
    expect(f.message).toContain('cargo 7')
    expect(f.message).toContain('the floor')
  })

  it('keeps two solids a link passes through as two records, and counts passes close together in one', () => {
    const tr = new FlowFactTracker([])
    tr.through(1, [hit(0.01), { ...hit(0.01), against: { part: 'chute' } }])
    tr.through(2, [])
    tr.through(3, [hit(0.02)])
    tr.through(4, [])
    expect(tr.facts().map((f) => [f.t, f.against![0], f.count ?? 1])).toEqual([[1, 'belt (guard)', 2], [1, 'chute', 1]])
    expect(tr.facts()[0]).toMatchObject({ depth: 0.02, duration: 3 })
    expect(tr.facts()[0]!.message).toContain('(2 times)')
    // a pass long after the last is a record of its own
    tr.through(4 + THROUGH_MERGE + 1, [hit(0.01)])
    expect(summarizeFlowFacts(tr.facts())).toBe('3 through')
  })
})

it('pauses on the chosen component without pausing on the same event elsewhere', () => {
  const tracker = new FlowFactTracker([])
  tracker.breakpoints = { kinds: [], repeats: [{ kind: 'failed', part: 'robotA' }], stallSeconds: 3 }
  tracker.failed('robotB', 1, [0, 0, 0], 'missed')
  expect(tracker.takeBreakpoint()).toBeUndefined()
  tracker.failed('robotA', 2, [0, 0, 0], 'missed')
  expect(tracker.takeBreakpoint()?.part).toBe('robotA')
  expect(tracker.facts()).toHaveLength(2)
})

it('keeps consumed logpoints across edits and rearms replacement rules', () => {
  const tracker = new FlowFactTracker([])
  const once = { kind: 'failed' as const, part: 'robotA', logOnly: true, once: true }
  const logs: number[] = []
  tracker.onLog = hit => logs.push(hit.t)
  const config = { kinds: [], repeats: [once], stallSeconds: 3 }
  tracker.breakpoints = { ...config, ignored: [once] }
  tracker.failed('robotA', 1, [0, 0, 0], 'missed')
  tracker.breakpoints = config
  tracker.failed('robotA', 2, [0, 0, 0], 'missed')
  tracker.breakpoints = { ...config, stallSeconds: 2 }
  tracker.failed('robotA', 3, [0, 0, 0], 'missed')
  tracker.breakpoints = { ...config, repeats: [{ ...once }] }
  tracker.failed('robotA', 4, [0, 0, 0], 'missed')
  expect(logs).toEqual([2, 4])
  expect(tracker.takeBreakpoint()).toBeUndefined()
})

it('remaps fired logpoints to restored rules and leaves each branch its own log callback', () => {
  const tracker = new FlowFactTracker([])
  const once = { kind: 'failed' as const, part: 'A', logOnly: true, once: true }
  // Allocate a rule slot that will be absent from the saved configuration.
  tracker.breakpoints = { kinds: [], repeats: [{ ...once, part: 'removed' }], stallSeconds: 3 }
  tracker.breakpoints = { kinds: [], repeats: [once, { ...once, part: 'B' }], stallSeconds: 2,
    ignored: [{ kind: 'failed', part: 'C' }] }
  const original: number[] = []
  tracker.onLog = fact => original.push(fact.t)
  tracker.failed('A', 1, [0, 0, 0], 'missed')
  const saved = tracker.fixedLineHistory()
  tracker.breakpoints = { kinds: ['failed'], stallSeconds: 1 }
  for (let n = 0; n < 2; n++) {
    const branch = new FlowFactTracker([])
    const times: number[] = []
    branch.onLog = fact => times.push(fact.t)
    branch.restoreFixedLineHistory(saved)
    expect(branch.breakpoints).toMatchObject({ stallSeconds: 2, ignored: [{ kind: 'failed', part: 'C' }] })
    branch.failed('A', 2, [0, 0, 0], 'missed')
    branch.failed('B', 3, [0, 0, 0], 'missed')
    branch.breakpoints = { ...branch.breakpoints, stallSeconds: 5 }
    branch.failed('B', 4, [0, 0, 0], 'missed')
    branch.breakpoints = { ...branch.breakpoints, repeats: [{ ...once }] }
    branch.failed('A', 5, [0, 0, 0], 'missed')
    expect(times).toEqual([3, 5])
    expect(branch.takeBreakpoint()).toBeUndefined()
  }
  expect(original).toEqual([1])
})

// The sim hands the tracker the parts whose beam readings or tags changed (FlowStepInput.beamParts), so a line of
// sensors with nothing happening costs nothing to watch. What it reports must be what it reports when it is handed
// every part on every step.
describe('flow facts from the beams that changed', () => {
  it('are the facts from looking at every beam on every step', () => {
    let seed = 12345
    const rnd = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) | 0
      return ((seed >>> 8) & 0xffff) / 0x10000
    }
    const parts = ['S1', 'S2', 'S3', 'S4', 'S5']
    const links = ['a', 'b']
    type Hits = Record<string, FlowBeamReading>
    const hits = new Map<string, Hits>(parts.map((p) => [p, { a: { hit: false, distance: 1 }, b: { hit: false, distance: 1 } }]))
    const tags = new Map<string, Record<string, number | boolean>>(parts.map((p) => [p, { Blocked: false, Alarm: false, Count: 0 }]))
    const every = new FlowFactTracker([])
    const changedOnly = new FlowFactTracker([])
    const seenHits = new Map<string, Hits>()
    const seenTags = new Map<string, Record<string, number | boolean>>()
    const none = new Float32Array(0)
    for (let step = 0; step < 6000; step++) {
      const t = step / 100
      for (const p of parts) {
        const now = hits.get(p)!
        let next: Hits | null = null
        for (const l of links) {
          const r = now[l]!
          // a blocked beam clears now and then, and a clear one is blocked again soon: short gaps, which are flickers
          if (rnd() < (r.hit ? 0.02 : 0.2)) (next ??= { ...now })[l] = { hit: !r.hit, distance: r.hit ? 1 : 0.4 }
        }
        const old = tags.get(p)!
        if (next) {
          // a reading changed: the tables are replaced, never written in place
          hits.set(p, next)
          tags.set(p, { ...old, Blocked: next.a!.hit, Count: (old.Count as number) + 1 })
        } else if (rnd() < 0.03) {
          // the part was called for another reason and one of its tags moved
          tags.set(p, { ...old, Alarm: !old.Alarm })
        }
      }
      const beamRows = new Map(parts.map(partId => [partId, { partId, beamHits: hits.get(partId), tags: tags.get(partId) }]))
      every.step({ t, count: 0, bodies: [], poses: none, beamRows })
      const beamParts = parts.filter((p) => seenHits.get(p) !== hits.get(p) || seenTags.get(p) !== tags.get(p))
      for (const p of parts) {
        seenHits.set(p, hits.get(p)!)
        seenTags.set(p, tags.get(p)!)
      }
      changedOnly.step({ t, count: 0, bodies: [], poses: none, beamRows, beamParts: beamParts.map(id => beamRows.get(id)!) })
    }
    every.finish()
    changedOnly.finish()
    const flickers = every.facts().filter((f) => f.kind === 'flicker')
    expect(flickers.length).toBeGreaterThan(20)
    expect(flickers.some((f) => (f.tags?.length ?? 0) > 0)).toBe(true)
    expect(flickers.some((f) => (f.count ?? 1) > 1)).toBe(true)
    expect(changedOnly.facts()).toEqual(every.facts())
  })
})
