import { useEffect, useState } from 'react'
import { MAX_SIM_HZ } from '../core/types'
import type { IRenderView } from '../render/api'
import type { StepStats } from '../sim/protocol'
import type { EditorController } from './controller'

/**
 * What the sim worker costs, in the terms a user can act on: how much of one core it is busy, and how high this
 * scene's physics rate could go on this machine. The stats overlay and the Scene inspector's rate field both read it.
 *
 * The worker's own number is ms per step, and that is the wrong thing to show on its own: raising the rate multiplies
 * the steps, not the cost of each, so it barely moves while the CPU cost doubles (some of it even shrinks per step,
 * because the frame build runs once per worker tick and the PLC scans on its own period, both shared across more
 * steps). Load = busy ms per real ms is the number that moves with the rate, and 100% is the point the sim can no
 * longer keep up, whatever the rate is.
 */

/** a StepStats read and the main-thread time it was read at */
export interface StepSample {
  stats: StepStats
  at: number
}

/** where the worker's time went in a window, as fractions of it (sum ~1); named as the overlay's rows read */
export interface StepSplit {
  /** what the parts cost: every part's step() (behaviors, sensing, scripts) and moving their rig bodies (drives:
   *  robot links, mostly, plus the pilot and held parts). Counted together so a robot-heavy scene reads as parts,
   *  not as an unexplained upkeep */
  parts: number
  /** the interleaved ST scans */
  plc: number
  /** Physics step: contacts, constraints, integration */
  physics: number
  /** per-box bookkeeping: the cull (its pose snapshot, shared with the sensors) and the frame build sent to the
   *  main thread, both O(cargo), plus the conveyor-surface sync (~nothing) */
  upkeep: number
}

export interface StepWindow {
  /** average worker ms per step over the window (step + frame build + PLC); null when no step ran (paused) */
  msPerStep: number | null
  /** busy ms per real ms over the window: 1 = one core flat out */
  load: number
  split: StepSplit | null
}

const worked = (s: StepStats): number => s.totalMs + s.frameTotalMs + s.plcTotalMs

/** the window between two samples; null if the counters went backwards (a new run reset them) or no time passed */
export function stepWindow(a: StepSample, b: StepSample): StepWindow | null {
  const elapsed = b.at - a.at
  const dSteps = b.stats.steps - a.stats.steps
  const dWorked = worked(b.stats) - worked(a.stats)
  if (elapsed <= 0 || dSteps < 0 || dWorked < 0) return null
  if (dSteps === 0) return { msPerStep: null, load: 0, split: null }
  let split: StepSplit | null = null
  if (dWorked > 0) {
    const d = (k: keyof StepStats['phases']): number => Math.max(0, b.stats.phases[k] - a.stats.phases[k])
    const parts = d('behaviors') + d('drives')
    const physics = d('solver')
    const plc = Math.max(0, b.stats.plcTotalMs - a.stats.plcTotalMs)
    const upkeep = Math.max(0, dWorked - parts - physics - plc)
    split = { parts: parts / dWorked, plc: plc / dWorked, physics: physics / dWorked, upkeep: upkeep / dWorked }
  }
  // capped: the counters arrive with the worker's frames, so a window can catch a burst of banked steps
  // whose time partly belongs to the window before
  return { msPerStep: dWorked / dSteps, load: Math.min(1, dWorked / elapsed), split }
}

/** the share of one core a run at `hz` costs at 1x speed, from its per-step cost */
export function loadAtRate(msPerStep: number, hz: number): number {
  return (msPerStep * hz) / 1000
}

/** leave this much of the core free: past it a busy moment (a cargo pile-up, a GC) puts the sim behind */
const HEADROOM = 0.8

/**
 * The highest physics rate this machine should sustain for the scene as it is now, rounded down to 10 Hz and capped
 * at MAX_SIM_HZ. An estimate: it assumes the per-step cost stays put, which errs low (the frame build and the PLC
 * scan get cheaper per step as the rate rises) and goes stale as cargo or parts are added.
 */
export function sustainableHz(msPerStep: number): number {
  if (msPerStep <= 0) return MAX_SIM_HZ
  return Math.min(MAX_SIM_HZ, Math.floor((HEADROOM * 1000) / msPerStep / 10) * 10)
}

/** a load at or over this is what limits the run (HEADROOM, the same line the rate estimate keeps clear of) */
export const LIMIT_LOAD = HEADROOM

/** one row of the sim split: what the time went to and its ms per step */
export interface SplitRow {
  label: string
  ms: number
}

/**
 * The split as rows under `sim`, each in ms per step, so they add up to the ms on the sim line (the time split by
 * share). ms and not a share of a share: a percentage under a percentage reads as the CPU's, and it moves whenever
 * another cost does, where "parts went from 0.6 to 1.2 ms" survives a rate or speed change. Each row points at a
 * different fix: parts = the parts (their logic and their rigs), plc = the program, physics = cargo and colliders.
 * The parent line is `sim`, not `physics`, because it is the whole worker and physics is only one row of it. `upkeep`
 * is the per-box bookkeeping and is not fixed overhead: the cull reads every box's pose each step and the frame build
 * packs every box's pose for the main thread (both O(cargo), world.ts `step` / `frame`), so it tracks the cargo
 * count. (The cull's pose snapshot is cached for the step and shared with every sensor, so upkeep also carries what
 * the beams would otherwise spend; measured 0.14-0.18 ms at 885 boxes, the cull's own check 0.004.) Fixed order, never
 * sorted, so rows don't jump as they wobble. `plc` only appears when a scan ran at all, so a scene
 * with no program has no `plc 0.00`. null when there is no split or step time yet.
 */
export function splitRows(split: StepSplit | null, msPerStep: number | null): SplitRow[] | null {
  if (!split || msPerStep === null) return null
  const rows: SplitRow[] = [{ label: 'parts', ms: split.parts * msPerStep }]
  if (split.plc > 0) rows.push({ label: 'plc', ms: split.plc * msPerStep })
  rows.push({ label: 'physics', ms: split.physics * msPerStep }, { label: 'upkeep', ms: split.upkeep * msPerStep })
  return rows
}

/** a row's ms, never rounded down to a reassuring 0.00 when it cost something */
export const rowMs = (ms: number): string => (ms > 0 && ms < 0.005 ? '<0.01' : ms.toFixed(2))

/** the view's cumulative frame counters (RenderStats cpuTotalMs / frames / gpuTotalMs / gpuFrames) and the time they were read at */
export interface RenderSample {
  cpuTotalMs: number
  frames: number
  submittedFrames: number
  presentedFrames?: number
  skippedFrames?: number
  /** null when the GPU isn't measured (WebGL, no timestamp queries, nothing resolved yet) */
  gpuTotalMs: number | null
  gpuFrames: number
  refreshMs?: number | null
  at: number
}

export interface RenderWindow {
  /** Browser submissions or native presents per second. */
  fps: number
  /** Editor callbacks per second, including retained frames. */
  tickHz: number
  idle: boolean
  /** average main-thread ms per frame; null when no frame ran */
  msPerFrame: number | null
  /** main-thread busy ms per real ms: 1 = the main thread did nothing but produce frames */
  load: number
  /** average GPU ms per frame; null when the GPU isn't measured or no frame resolved in the window */
  gpuMsPerFrame: number | null
  /** GPU busy ms per real ms, at most 1; null with gpuMsPerFrame */
  gpuLoad: number | null
}

/**
 * The render side over a window, weighted by time the way the sim side is. The view's per-frame EMAs can't be
 * used for this: the interval it advances by is clamped to 100 ms and the work is not, so under hitches the averaged
 * interval overstates the frame rate and work / interval reads several times 100% (RenderStats.cpuTotalMs). Sampled
 * on the main thread, so a sample can never fall inside a frame: a 1.5 s frame is wholly inside the window that
 * waited for it, and the main thread's load needs no cap.
 *
 * GPU timings arrive in batches. Estimate load from the cost per sampled image and the
 * number of images drawn in the window. Retained callbacks cost no GPU time.
 */
export function renderWindow(a: RenderSample, b: RenderSample): RenderWindow | null {
  const elapsed = b.at - a.at
  const dFrames = b.frames - a.frames
  const dCpu = b.cpuTotalMs - a.cpuTotalMs
  const submitted = b.submittedFrames - a.submittedFrames
  const dSkipped = (b.skippedFrames ?? 0) - (a.skippedFrames ?? 0)
  if (elapsed <= 0 || dFrames < 0 || submitted < 0 || dSkipped < 0 || dSkipped > dFrames || dCpu < 0) return null
  if (b.presentedFrames === undefined && submitted > dFrames) return null
  if ((a.presentedFrames === undefined) !== (b.presentedFrames === undefined)) return null
  const images = (b.presentedFrames ?? b.submittedFrames) - (a.presentedFrames ?? a.submittedFrames)
  if (images < 0) return null
  const fps = images * 1000 / elapsed
  const tickHz = dFrames * 1000 / elapsed
  const idle = dFrames > 0 && !images && !submitted && !dSkipped
  let gpuMsPerFrame: number | null = null
  let gpuLoad: number | null = null
  const dGpuFrames = b.gpuFrames - a.gpuFrames
  if (a.gpuTotalMs !== null && b.gpuTotalMs !== null) {
    if (idle) {
      gpuMsPerFrame = gpuLoad = 0
    } else if (images > 0 && dGpuFrames > 0) {
      const cost = Math.min(elapsed, images * (b.gpuTotalMs - a.gpuTotalMs) / dGpuFrames)
      gpuMsPerFrame = cost / images
      gpuLoad = cost / elapsed
    }
  }
  return { fps, tickHz, idle, msPerFrame: dFrames > 0 ? dCpu / dFrames : null, load: dCpu / elapsed, gpuMsPerFrame, gpuLoad }
}

/** what holds the run back, for the stats window's warning line */
export type Limit = 'sim' | 'render' | 'gpu'

/**
 * A side's time against its budget: the main thread's and the GPU's ms per frame against the display's refresh
 * interval, the sim's ms per step against the time one step has at its rate and speed. Over 1 is too slow, by that
 * much; under 1 is headroom. This is the stats window's percentage, not the busy share (ms per real ms): when frames
 * run late there are fewer of them, so a busy share stays under 100% however far over budget each frame is (a GPU at
 * 18.3 ms a frame on a 60 Hz display reads 90% busy at 49 fps). null when the side isn't measured.
 */
export function budgetShare(ms: number | null, budgetMs: number | null): number | null {
  return ms === null || budgetMs === null || !(budgetMs > 0) ? null : ms / budgetMs
}

/** each side's budgetShare, limitOf's input; gpu is null where the GPU isn't measured */
export interface Shares {
  render: number | null
  gpu: number | null
  sim: number | null
}

/** a frame rate under this share of the display's rate is behind it */
const BEHIND = 0.87

/**
 * Which side limits the run, or null when none does: the side furthest into its budget, once it is at LIMIT_LOAD of
 * it. Without a GPU measurement, a frame rate behind the display that neither CPU side explains is put down to the
 * GPU, by elimination, as drei's PerformanceMonitor judges from the frame rate alone.
 */
export function limitOf(shares: Shares, fps: number | null, refreshMs: number | null): Limit | null {
  const sides: [Limit, number | null][] = [
    ['sim', shares.sim],
    ['render', shares.render],
    ['gpu', shares.gpu],
  ]
  let top: Limit | null = null
  let topShare = LIMIT_LOAD
  for (const [side, share] of sides) {
    if (share !== null && share >= topShare) {
      top = side
      topShare = share
    }
  }
  if (top || shares.gpu !== null) return top
  if (fps === null || fps <= 0 || refreshMs === null) return null
  return fps * (refreshMs / 1000) < BEHIND ? 'gpu' : null
}

/** the render side as the stats window reads it */
export interface RenderReading {
  tickHz: number | null
  idle: boolean
  /** the main thread's busy share */
  load: number | null
  /** null when the GPU isn't measured */
  gpuMsPerFrame: number | null
  /** the GPU's busy share */
  gpuLoad: number | null
}

export interface RenderMeter extends RenderReading {
  msPerFrame: number | null
}

/** poll the view's frame counters; empty until the first window completes */
export function useRenderMeter(view: IRenderView | null, intervalMs = 500): RenderMeter {
  const [meter, setMeter] = useState<RenderMeter>({ tickHz: null, idle: false, msPerFrame: null, load: null, gpuMsPerFrame: null, gpuLoad: null })
  useEffect(() => {
    if (!view) return
    const samples: RenderSample[] = []
    const id = setInterval(() => {
      const s = view.getStats()
      const w = slide(samples, { ...s, at: performance.now() }, renderWindow)
      if (!w) return
      setMeter((m) => ({
        tickHz: w.tickHz,
        idle: w.idle,
        msPerFrame: w.msPerFrame ?? m.msPerFrame,
        load: w.load,
        // a window in which no GPU frame resolved keeps the last reading; a GPU that stopped being measured clears it
        gpuMsPerFrame: s.gpuTotalMs === null ? null : (w.gpuMsPerFrame ?? m.gpuMsPerFrame),
        gpuLoad: s.gpuTotalMs === null ? null : (w.gpuLoad ?? m.gpuLoad),
      }))
    }, intervalMs)
    return () => clearInterval(id)
  }, [view, intervalMs])
  return meter
}

/** polls one frame-rate reading spans: a second at DRAW_POLL_MS */
const DRAW_POLLS = 4
/** short, so that a brief pause in an orbit counts as still time */
const DRAW_POLL_MS = 250

/**
 * The frame rate for the stats window. While the picture moves it is the images drawn per second. While it is still
 * the view keeps the last image and draws nothing, so it is the rate the view runs at, ready to draw. Mixing the two
 * would make the rate dip each time the camera stops, so a window holds moving polls only or still polls only. The
 * polls in which motion starts and stops are partly drawn and are left out: a moving window starts after its first
 * poll, and a moving poll is counted once the next one is moving too.
 */
export class DrawRate {
  /** frames per second; null until measured */
  fps: number | null = null
  private prev: RenderSample | null = null
  private samples: RenderSample[] = []
  private still = false

  push(cur: RenderSample): void {
    const before = this.prev
    const poll = before && renderWindow(before, cur)
    // no view frame yet, at under 4 Hz: the next poll tells whether the picture is moving
    if (poll && poll.tickHz === 0 && poll.fps === 0) return
    this.prev = cur
    if (!before || !poll) {
      this.samples = []
      return
    }
    if (poll.idle !== this.still) {
      this.still = poll.idle
      this.samples = poll.idle ? [before] : []
    }
    if (!poll.idle) this.measure()
    this.samples.push(cur)
    if (this.samples.length > DRAW_POLLS + 1) this.samples.shift()
    if (poll.idle) this.measure()
  }

  /** forget the open window and keep the rate */
  restart(): void {
    this.prev = null
    this.samples = []
  }

  private measure(): void {
    const last = this.samples.at(-1)
    const w = last && this.samples.length > 1 ? renderWindow(this.samples[0]!, last) : null
    if (!w) return
    // desktop callbacks can arrive faster than the display refreshes
    const most = last?.presentedFrames !== undefined && last.refreshMs ? 1000 / last.refreshMs : Infinity
    this.fps = this.still ? Math.min(w.tickHz, most) : w.fps
  }
}

/** the view's DrawRate; null until measured */
export function useDrawRate(view: IRenderView | null): number | null {
  const [fps, setFps] = useState<number | null>(null)
  useEffect(() => {
    setFps(null)
    if (!view) return
    const rate = new DrawRate()
    const id = setInterval(() => {
      // a hidden page gets no frames, which would read as 0 fps and stand after it is shown again
      if (document.hidden) return rate.restart()
      rate.push({ ...view.getStats(), at: performance.now() })
      setFps(rate.fps)
    }, DRAW_POLL_MS)
    return () => clearInterval(id)
  }, [view])
  return fps
}

/** how many polls one reading spans: the step loop is bursty (backlog banked in one tick, repaid in the next), so
 *  one 500 ms window swings; a second's worth is steady enough to read and still follows a real change promptly */
const WINDOW_POLLS = 2

/**
 * Add a sample and measure the window from the oldest kept one to it. Every number in a reading comes from that one
 * window. Averaging the rate and the load across windows while the per-frame cost comes from the latest alone gives
 * three numbers that do not multiply out (25 fps at 124.5 ms a frame reading 55%). A counter reset (a new run, a
 * remounted view) restarts the window.
 */
function slide<S, W>(samples: S[], cur: S, measure: (a: S, b: S) => W | null): W | null {
  samples.push(cur)
  if (samples.length > WINDOW_POLLS + 1) samples.shift()
  const w = measure(samples[0]!, cur)
  if (w === null) samples.splice(0, samples.length - 1)
  return samples.length > 1 ? w : null
}

export interface StepMeter {
  /** last measured ms per step; kept through a pause, since the cost of a step has not changed */
  msPerStep: number | null
  /** smoothed load over the recent windows; 0 while paused */
  load: number | null
  split: StepSplit | null
}

const EMPTY: StepMeter = { msPerStep: null, load: null, split: null }

/** poll the controller's step counters while a run is going; empty when stopped */
export function useStepMeter(controller: EditorController | null, running: boolean, intervalMs = 500): StepMeter {
  const [meter, setMeter] = useState<StepMeter>(EMPTY)
  useEffect(() => {
    setMeter(EMPTY)
    if (!running || !controller) return
    const samples: StepSample[] = []
    const id = setInterval(() => {
      const stats = controller.stepStats
      if (!stats) return
      const w = slide(samples, { stats, at: performance.now() }, stepWindow)
      if (!w) return
      setMeter((m) => ({ msPerStep: w.msPerStep ?? m.msPerStep, load: w.load, split: w.split ?? m.split }))
    }, intervalMs)
    return () => clearInterval(id)
  }, [controller, running, intervalMs])
  return meter
}
