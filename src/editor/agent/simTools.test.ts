// The agent tools that hold and step the live sim (simTools.ts), and get_cargo's paused detail, against a stand-in
// controller: what each sends the sim, and how it reads the answer. The worker's side is sim/worker.ts.
import { describe, expect, it } from 'vitest'
import { callAgentTool, type AgentController, type AgentToolContext } from './tools'
import { Recording, RecordingEncoder } from '../../core/live/recording'
import { TagChangeHistory } from '../../core/live/tagChanges'
import { t } from '../../core/i18n'
import { SimClient } from '../../sim/client'
import { RecordingTooLarge } from '../../core/replayState'
import { recordingSaveError, ReplayRefused } from '../controller/recording'
import { EditorStore } from '../store/store'
import { CARGO_KIND_BOX } from '../../core/frame'
import { parcelRestPositions } from '../../core/parcelMesh'
import type { BoxFrame } from '../../core/frame'
import type { CargoDetail, StepDone } from '../../sim/client'

/** A controller whose sim stands at `simTime` and steps at `hz`; records every stepBy it is asked for. */
function standIn(store: EditorStore, simTime = 0, hz = 60) {
  const asked: { steps?: number; until?: number }[] = []
  let t = simTime
  const frame = (): BoxFrame =>
    ({
      count: 1,
      ids: new Uint32Array([4]),
      positions: new Float32Array([1, 0.5, 0]),
      quats: new Float32Array([0, 0, 0, 1]),
      halfExtents: new Float32Array([0.2, 0.2, 0.2]),
      colors: new Float32Array([1, 1, 1]),
      kinds: new Uint8Array([CARGO_KIND_BOX]),
      partIds: [null],
      simTime: t,
    }) as unknown as BoxFrame
  const c = {
    plcFault: null,
    lastFrame: frame(),
    sim: {
      flowFacts: new SimClient().flowFacts,
      interventions: new SimClient().interventions,
      setFlowBreakpoints: SimClient.prototype.setFlowBreakpoints,
      runHz: hz,
      inspectCargo: (): Promise<CargoDetail> =>
        Promise.resolve({ simTime: t, ids: new Uint32Array([4]), velocities: new Float32Array([0.6, 0, -0.0004]), touching: [[4, ['belt_1', 'floor']]] }),
    },
    setPaused: (p: boolean) => store.setPaused(p),
    stepBy: (opts: { steps?: number; until?: number }): Promise<StepDone> => {
      asked.push(opts)
      const n = opts.until !== undefined ? Math.ceil((opts.until - t) * hz - 1e-9) : opts.steps!
      t += n / hz
      c.lastFrame = frame()
      return Promise.resolve({ simTime: t, steps: n })
    },
  }
  return { c: c as unknown as AgentController, asked }
}

function running(simTime = 0): { ctx: AgentToolContext; asked: { steps?: number; until?: number }[] } {
  const store = new EditorStore()
  store.setState({ running: true })
  const { c, asked } = standIn(store, simTime)
  return { ctx: { store, controller: c }, asked }
}

async function ok(c: AgentToolContext, name: string, args: unknown = {}): Promise<Record<string, unknown>> {
  const r = await callAgentTool(c, name, args)
  if (!r.ok) throw new Error(`${name} refused: ${r.error}`)
  return r.value as Record<string, unknown>
}

async function refused(c: AgentToolContext, name: string, args: unknown = {}): Promise<string> {
  const r = await callAgentTool(c, name, args)
  if (r.ok) throw new Error(`${name} was expected to refuse`)
  return r.error
}

it('reports the recording size limit and replay refusal cleanly, and does not expose export_recording to agents', async () => {
  const { ctx } = running(2)
  const failure = new RecordingTooLarge()
  const message = recordingSaveError(failure)
  expect(t(message)).toMatch(/128 MiB/)
  expect(await refused(ctx, 'export_recording')).toMatch(/no tool 'export_recording'/)
  expect(t(recordingSaveError(new ReplayRefused()))).toMatch(/replay/i)
  expect(() => recordingSaveError(new Error('unexpected'))).toThrow('unexpected')
})

it('reads the current shell in live and interpolated cargo snapshots', async () => {
  const { ctx } = running()
  const history = new Recording()
  const encoder = new RecordingEncoder()
  const frame = ctx.controller!.lastFrame!
  for (const time of [1, 2]) {
    const positions = parcelRestPositions([.2, .2 / time, .2])
    for (let i = 0; i < positions.length; i++) positions[i] = positions[i]! + frame.positions[i % 3]!
    frame.deformations = [{ id: 4, positions }]
    history.accept(encoder.encode({ ...frame, simTime: time }, null, false, history.budget))
  }
  Object.assign(ctx.controller!, { recording: { history } })
  expect(await ok(ctx, 'get_cargo')).toMatchObject({
    cargo: [{ id: 4, size: [.4, .4, .4], shellBounds: { min: [.8, .4, -.2], max: [1.2, .6, .2] } }],
  })
  expect(await ok(ctx, 'inspect_recording', { times: [1.5], sampled: true, cargo: [4] })).toMatchObject({
    bodies: [{ id: 4, shellBounds: { min: [.8, .35, -.2], max: [1.2, .65, .2] } }],
  })
})

it('queries recorded positions, part tags and Watch values without stepping the run', async () => {
  const { ctx, asked } = running(8)
  const history = new Recording()
  const encoder = new RecordingEncoder()
  for (const simTime of [1, 2]) {
    const frame = { ...ctx.controller!.lastFrame!, simTime, tags: { gate: { open: simTime === 2 } } }
    history.accept(encoder.encode(frame, { scan: simTime }, false, history.budget))
  }
  Object.assign(ctx.controller!, { recording: { history, info: () => ({ frames: history.count }) } })
  expect(await ok(ctx, 'inspect_recording')).toMatchObject({ frames: 2 })
  expect(await ok(ctx, 'inspect_recording', { times: [1.5], sampled: true, part: 'gate' })).toMatchObject({ tags: { open: false }, watch: { scan: 1 } })
  expect(await ok(ctx, 'inspect_recording', { trajectory: 4, from: 2 })).toMatchObject({ points: [{ time: 2, value: [1, 0.5, 0] }] })
  expect(await ok(ctx, 'inspect_recording', { signal: 'open', part: 'gate' })).toMatchObject({ points: [{ value: false }, { value: true }] })
  expect(await ok(ctx, 'inspect_recording', { signal: 'scan' })).toMatchObject({ points: [{ value: 1 }, { value: 2 }] })
  expect(await refused(ctx, 'inspect_recording', { times: [8], sampled: true })).toMatch(/outside/)
  expect(ctx.controller!.lastFrame!.simTime).toBe(8)
  expect(asked).toEqual([])
})

it('answers a tag at the parts boundary from its exact history, a one-step pulse included, and a Watch name from samples', async () => {
  const { ctx } = running(8)
  const history = new Recording()
  const encoder = new RecordingEncoder()
  for (const simTime of [1, 2]) history.accept(encoder.encode({ ...ctx.controller!.lastFrame!, simTime }, { scan: simTime }, false, history.budget))
  const tags = new TagChangeHistory()
  tags.accept([{ t: 0, tag: 'Eye', value: false, part: 'eye1' }, { t: 0, tag: 'Run', value: false }])
  tags.accept([{ t: 1.401, tag: 'Eye', value: true, part: 'eye1' }, { t: 1.402, tag: 'Eye', value: false, part: 'eye1' }])
  Object.assign(ctx.controller!, { recording: { history, tags } })
  expect(await ok(ctx, 'inspect_recording', { signal: 'Eye', from: 1 })).toEqual({
    exact: true, from: 1, valueAtFrom: false,
    changes: [{ time: 1.401, value: true, part: 'eye1' }, { time: 1.402, value: false, part: 'eye1' }],
  })
  expect(await ok(ctx, 'inspect_recording', { signal: 'Run' })).toMatchObject({ exact: true, from: 0, valueAtFrom: false, changes: [] })
  // not a boundary tag: the Watch sample, as before
  expect(await ok(ctx, 'inspect_recording', { signal: 'scan' })).toMatchObject({ points: [{ value: 1 }, { value: 2 }] })
  expect(await ok(ctx, 'inspect_recording', { times: [1.5], sampled: true, part: 'eye1' })).toMatchObject({ tags: { Eye: false }, tagsExact: true })
    history.scans.accept({ from: 1, to: 2, initial: { Run: false, Count: 0 }, changes: [
      { t: 1.01, tag: 'Run', value: true, scan: 1 }, { t: 1.02, tag: 'Run', value: false, scan: 2 },
      ...Array.from({ length: 520 }, (_, i) => ({ t: 1.5, tag: 'Count', value: i + 1, scan: i + 3 })),
    ] })
    expect(await ok(ctx, 'inspect_recording', { signal: 'Run', source: 'plc' })).toMatchObject({
      exact: true, from: 1, to: 2, valueAtFrom: false, changes: [{ time: 1.01, value: true, scan: 1 }, { time: 1.02, value: false, scan: 2 }],
    })
    expect(await ok(ctx, 'inspect_recording', { signal: 'Count' })).toMatchObject({ nextFrom: 1.5, nextScan: 502 })
    expect(await ok(ctx, 'inspect_recording', { signal: 'Count', from: 1.5, afterScan: 502 })).toMatchObject({
      valueAtFrom: 500, changes: expect.arrayContaining([{ time: 1.5, scan: 503, value: 501 }]),
    })
})

it("show_replay_at puts the person's view at a recorded moment and turns the camera onto the cargo asked for", async () => {
  const { ctx } = running(8)
  const history = new Recording()
  const encoder = new RecordingEncoder()
  for (const simTime of [1, 2]) history.accept(encoder.encode({ ...ctx.controller!.lastFrame!, simTime }, {}, false, history.budget))
  const seeks: number[] = []
  const poses: { tx: number; ty: number; tz: number; px: number; py: number; pz: number }[] = []
  const view = { restingPose: () => ({ px: 10, py: 0, pz: 0, tx: 0, ty: 0, tz: 0 }), setCameraPose: (p: (typeof poses)[number]) => poses.push(p) }
  Object.assign(ctx.controller!, { recording: { history, seek: (t: number) => seeks.push(t) }, view })
  expect(await ok(ctx, 'control_sim', { action: 'show_replay', time: 1.5, cargo: 4 })).toMatchObject({ time: 1.5, cargo: 4 })
  expect(seeks).toEqual([1.5])
  // looking along +x from 10 m away: the same direction, brought in to the far limit of 6 m
  expect(poses).toEqual([{ tx: 1, ty: 0.5, tz: 0, px: 7, py: 0.5, pz: 0 }])
  expect(await refused(ctx, 'control_sim', { action: 'show_replay', time: 9 })).toMatch(/outside recording/)
  expect(await refused(ctx, 'control_sim', { action: 'show_replay', time: 1, cargo: 99 })).toMatch(/cargo 99/)
  expect(seeks).toEqual([1.5])
})

describe('agent tools: holding the live sim', () => {
  it('pause holds the run where it is and says the sim time; resume lets it go', async () => {
    const { ctx, asked } = running(3.5)
    expect(await ok(ctx, 'control_sim', { action: 'pause' })).toEqual({ paused: true, simTime: 3.5, steps: 0 })
    // the zero-step request is what waits for the frame showing the paused world
    expect(asked).toEqual([{ steps: 0 }])
    expect(await ok(ctx, 'control_sim', { action: 'run' })).toEqual({ running: true, paused: false })
  })

  it('refuses while stopped', async () => {
    const store = new EditorStore()
    const { c } = standIn(store)
    const ctx = { store, controller: c }
    expect(await refused(ctx, 'control_sim', { action: 'pause' })).toMatch(/not running/)
    expect(await refused(ctx, 'control_sim', { action: 'step' })).toMatch(/not running/)
  })

  it('step pauses a running sim first, then takes one step by default', async () => {
    const { ctx, asked } = running(1)
    const r = await ok(ctx, 'control_sim', { action: 'step' })
    expect(ctx.store.getState().paused).toBe(true)
    expect(asked).toEqual([{ steps: 0 }, { steps: 1 }])
    expect(r).toMatchObject({ paused: true, steps: 1 })
  })

  it('step turns seconds into whole steps at the run rate, and runs until a sim time', async () => {
    const { ctx, asked } = running(2)
    await ok(ctx, 'control_sim', { action: 'pause' })
    await ok(ctx, 'control_sim', { action: 'step', seconds: 0.5 })
    expect(asked.at(-1)).toEqual({ steps: 30 })
    const r = await ok(ctx, 'control_sim', { action: 'step', until: 4 })
    expect(asked.at(-1)).toEqual({ until: 4 })
    expect(r.simTime).toBe(4)
  })

  it('step refuses going back, more than the cap, and more than one way to say how far', async () => {
    const { ctx } = running(10)
    await ok(ctx, 'control_sim', { action: 'pause' })
    expect(await refused(ctx, 'control_sim', { action: 'step', until: 5 })).toMatch(/already at 10 s/)
    expect(await refused(ctx, 'control_sim', { action: 'step', seconds: 500 })).toMatch(/at most 120 s/)
    expect(await refused(ctx, 'control_sim', { action: 'step', until: 200 })).toMatch(/at most 120 s/)
    expect(await refused(ctx, 'control_sim', { action: 'step', steps: 2, seconds: 1 })).toMatch(/one of/)
    expect(await refused(ctx, 'control_sim', { action: 'step', steps: 1.5 })).toMatch(/whole number/)
  })

  it('rewind pauses, asks for the step of that time, and passes on why it was refused', async () => {
    const { ctx } = running(10)
    const steps: number[] = []
    let answer: string | null = null
    const { ctx: earlier } = running(4.5)
    const stepBy = ctx.controller!.stepBy
    Object.assign(ctx.controller!, { rewindTo: (step: number) => {
      steps.push(step)
      if (answer === null) ctx.controller!.stepBy = earlier.controller!.stepBy
      return Promise.resolve(answer)
    } })
    expect(await ok(ctx, 'control_sim', { action: 'rewind', time: 4.5 })).toMatchObject({ paused: true, simTime: 4.5, rewoundFrom: 10 })
    ctx.controller!.stepBy = stepBy
    expect(ctx.store.getState().paused).toBe(true)
    expect(steps).toEqual([270])
    answer = 'The step is outside the recorded run'
    Object.assign(ctx.controller!.sim!, { replayCut: { reason: 'fault', t: 3, message: 'division by zero (line 2, column 6)' } })
    expect(await refused(ctx, 'control_sim', { action: 'rewind', time: 5 })).toMatch(/outside the recorded run.*paused at 10 s.*ended at 3 s \(division by zero/)
    for (const time of [0, 10, 12]) expect(await refused(ctx, 'control_sim', { action: 'rewind', time })).toMatch(/before the present 10 s/)
    expect(steps).toHaveLength(2)
  })

  it('apply_program sends an edit to the running PLC once, and says when it is declined', async () => {
    const { ctx } = running(2)
    let accept = false
    Object.assign(ctx.controller!, { programReloadBlocker: null, programOutOfDate: true, applyProgram: () => Promise.resolve(accept) })
    expect(await refused(ctx, 'control_sim', { action: 'apply_program' })).toMatch(/keeps its program/)
    accept = true
    expect(await ok(ctx, 'control_sim', { action: 'apply_program' })).toEqual({ applied: true, simTime: 2 })
    Object.assign(ctx.controller!, { programOutOfDate: false })
    expect(await ok(ctx, 'control_sim', { action: 'apply_program' })).toMatchObject({ applied: false })
  })

  it('get_cargo adds velocity and contacts while paused, and not while running', async () => {
    const { ctx } = running(1)
    const live = await ok(ctx, 'get_cargo')
    expect(live.paused).toBeUndefined()
    expect((live.cargo as Record<string, unknown>[])[0]!.vel).toBeUndefined()
    await ok(ctx, 'control_sim', { action: 'pause' })
    const held = await ok(ctx, 'get_cargo')
    expect(held.paused).toBe(true)
    expect((held.cargo as Record<string, unknown>[])[0]).toMatchObject({ id: 4, vel: [0.6, 0, -0], touching: ['belt_1', 'floor'] })
  })
})

it('shares event filters and breakpoint settings with the live sim', async () => {
  const { ctx } = running()
  const log = ctx.controller!.sim!.flowFacts
  const fact = { id: 1, kind: 'dropped' as const, t: 2, part: 'belt', cargo: 4, at: [1, 2, 3] as [number, number, number], message: 'dropped' }
  log.accept([fact])
  expect(await ok(ctx, 'get_simulation_events', { id: 1 })).toEqual(fact)
  expect(await refused(ctx, 'configure_events', { ignore: { action: 'add', kind: 'flicker', link: 'beam' } })).toMatch(/part/)
  expect(await refused(ctx, 'configure_events', { ignore: { action: 'add', kind: 'stalled', part: 'missing' } })).toMatch(/no part/)
  const rule = { kind: 'dropped' }
  expect(await ok(ctx, 'configure_events', { ignore: { action: 'add', ...rule } })).toMatchObject({ ignore: { changed: true } })
  expect(await ok(ctx, 'configure_events', { ignore: { action: 'add', ...rule } })).toMatchObject({ ignore: { changed: false } })
  expect(await ok(ctx, 'get_simulation_events')).toMatchObject({ events: [fact], ignoredIds: [1], ignoreRules: [rule] })
  expect(await ok(ctx, 'configure_events', { ignore: { action: 'remove', ...rule } })).toMatchObject({ ignore: { changed: true } })
  expect(await ok(ctx, 'get_simulation_events')).toMatchObject({ ignoreRules: [] })
  expect((await ok(ctx, 'get_simulation_events', { cargo: 4 })).events).toEqual([fact])
  expect((await ok(ctx, 'get_simulation_events', { beforeId: 1 })).events).toEqual([])
  // a box picked up by hand before it dropped: the event says so, and one on another box does not
  const done = ctx.controller!.sim!.interventions
  done.accept([{ t: 1, type: 'grabBody', body: 4 }, { t: 1.2, type: 'releaseBody', body: 4 }, { t: 1.5, type: 'freezeBody', part: 'other', on: true }])
  expect((await ok(ctx, 'get_simulation_events', { id: 1 })).after).toEqual({ t: 1.2, type: 'releaseBody', body: 4 })
  expect(await ok(ctx, 'get_simulation_events')).toMatchObject({ events: [{ id: 1, after: { type: 'releaseBody' } }] })
  done.accept([{ t: 2.5, type: 'freezeBody', body: 4, on: true }])
  expect((await ok(ctx, 'get_simulation_events', { id: 1 })).after).toMatchObject({ type: 'releaseBody' })
  expect(await refused(ctx, 'configure_events', { breakpoints: { kinds: ['unknown'] } })).toMatch(/unknown/)
  await ok(ctx, 'configure_events', { breakpoints: { kinds: ['dropped'] } })
  expect(log.breakpoints.kinds).toEqual(['dropped'])
  expect(log.breakpoints.setByAgent).toEqual(['dropped'])
  expect(await ok(ctx, 'control_sim', { action: 'step', untilBreakpoint: true, seconds: 1 })).toMatchObject({ paused: true, steps: 60 })
  await ok(ctx, 'configure_events', {
    breakpoints: {
      kinds: [], variable: 'Count', variableLabel: 'Cycle count changes',
      zonePart: 'sink', zoneLink: 'mouth', zoneLabel: 'Product reaches the exit',
    },
  })
  expect(log.activeCount).toBe(2)
  expect(log.breakpoints.setByAgent).toContain(log.breakpoints.conditions![0]!.id)
  expect(log.breakpoints.setByAgent).toHaveLength(2)
  expect((await ok(ctx, 'get_simulation_events')).breakpoints).toMatchObject({
    conditions: [{ test: { type: 'change', key: 'Count' }, name: 'Cycle count changes' }],
    zones: [{ part: 'sink', link: 'mouth', name: 'Product reaches the exit' }],
  })
  log.configure({ ...log.breakpoints, conditions: log.breakpoints.conditions?.map(c => ({ ...c, disabled: true })),
    zones: log.breakpoints.zones?.map(z => ({ ...z, disabled: true })) })
  expect(log.activeCount).toBe(0)
  expect(await refused(ctx, 'control_sim', { action: 'step', untilBreakpoint: true })).toMatch(/configure_events/)
  await ok(ctx, 'configure_events', { breakpoints: { kinds: [] } })
  expect(await refused(ctx, 'control_sim', { action: 'step', untilBreakpoint: true })).toMatch(/configure_events/)
})
