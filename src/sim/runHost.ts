import { Command, Outcome, Phase } from '../core/oipRuntime.generated'
import { runtimeInstance } from '../core/runtimeModule'

export { Command }

/** The world owns its component tables. A callback operates on a whole phase. */
export interface WorldPhases {
  begin(step: number, afterParts?: () => void): number
  parts(): void
  flow(): void
  drives(): void
  surfaces(): number
  solve(): number
  commit(nextStep: number, flags: number): void
  pending?: Promise<void>
}

type Callback = (op: number, a: number, b: number) => number

interface WorkerHooks {
  start(): void
  overlap(): boolean
  breakpoint(step: number): boolean
  hasController(): boolean
  publish(held: boolean, fullWatch: boolean): void
  reply(seq: number, steps: number, interrupted: boolean, hit: boolean): void
}

interface Wasm {
  init(hz: number): void
  command(code: number, a: number, b: number, c: number): void
  pump(): void
  next_wake_ms(refreshMs: number, intervalMs: number): number
  refresh_backup_ms(refreshMs: number, intervalMs: number): number
  once(step: number, dt: number, resume: boolean): number
  catch_up(scale: number, hz: number): number
}

function instantiate(phase: Callback): Wasm {
  return runtimeInstance({ phase, now: () => performance.now() }) as Wasm
}

interface RunHooks {
  scan(next: number, check?: (hash: number | null) => boolean): boolean
  checkpoint(): void
  afterParts(): void
  step(afterParts?: () => void): void | boolean | Promise<void>
}

/** Shared dispatch for a live worker, replay or a world without a controller. */
export class StepHost {
  private pending?: Promise<void>
  private worker?: WorkerHooks
  private check?: (hash: number | null) => boolean
  private afterParts?: () => void

  constructor(private readonly phases?: WorldPhases, private readonly run?: RunHooks) {}

  private readonly phase: Callback = (op, a, b) => {
    const p = this.phases
    const worker = this.worker
    switch (op) {
      case Phase.Scan:
        if (worker) {
          worker.start()
          this.afterParts = worker.overlap() ? this.run!.afterParts : undefined
        }
        return this.run && !this.run.scan(a, this.check) ? 1 : 0
      case Phase.Begin: {
        if (p) {
          const state = p.begin(a, this.afterParts)
          if (state === Outcome.Deferred) this.pending = p.pending
          return state
        }
        // A compiled headless belt world supplies its own single-step operation.
        const result = this.run!.step(this.afterParts)
        if (!(result instanceof Promise)) return 1
        this.pending = result
        return Outcome.Deferred
      }
      case Phase.Parts: p!.parts(); break
      case Phase.AfterParts: this.afterParts?.(); break
      case Phase.Flow: p!.flow(); break
      case Phase.Drives: p!.drives(); break
      case Phase.Surfaces: return p!.surfaces()
      case Phase.Solve: return p!.solve()
      case Phase.Commit: p?.commit(a, b); break
      case Phase.Checkpoint: this.run?.checkpoint(); break
      case Phase.Breakpoint: return Number(worker!.breakpoint(a))
      case Phase.HasController: return Number(worker!.hasController())
      case Phase.Publish: worker!.publish(!!a, !!b); break
      case Phase.Reply:
      case Phase.Interrupted:
      case Phase.Hit: worker!.reply(a, b, op === Phase.Interrupted, op === Phase.Hit); break
      default: throw Error('Unknown simulation phase ' + op)
    }
    return 0
  }

  private resume(complete: () => void): Promise<void> {
    const pending = this.pending
    this.pending = undefined
    if (!pending) throw Error('Missing deferred contact step')
    return pending.then(complete)
  }

  once(step: number, dt: number, overlap: boolean | (() => void), check?: (hash: number | null) => boolean): boolean | Promise<void> {
    this.check = check
    this.afterParts = typeof overlap === 'function' ? overlap : overlap ? this.run?.afterParts : undefined
    const result = single(this.phase, step, dt, false)
    if (result === Outcome.Deferred) return this.resume(() => { single(this.phase, step, dt, true) })
    return result === Outcome.Complete
  }

  schedule(hz: number, worker: WorkerHooks) {
    this.worker = worker
    const runtime = instantiate(this.phase)
    runtime.init(hz)
    const pump = () => runtime.pump()
    return {
      clock: {
        nextWake: runtime.next_wake_ms,
        refreshBackup: runtime.refresh_backup_ms,
      },
      command: (code: number, a = 0, b = NaN, c = NaN) => runtime.command(code, a, b, c),
      pump: () => {
        pump()
        if (this.pending) return this.resume(pump)
      },
    }
  }
}

// The single-step entry point keeps no world state between calls. Reuse the
// module across short-lived test and replay worlds, including nested calls.
let current: Callback | undefined
let headless: Wasm | undefined
function shared(): Wasm {
  return headless ??= instantiate((op, a, b) => current!(op, a, b))
}
function single(callback: Callback, step: number, dt: number, resume: boolean): number {
  const previous = current
  current = callback
  try { return shared().once(step, dt, resume) }
  finally { current = previous }
}

export function catchUpSteps(scale: number, hz: number): number {
  return shared().catch_up(scale, hz)
}

const standalone = new WeakMap<WorldPhases, StepHost>()
export function stepWorld(phases: WorldPhases, step: number, afterParts?: () => void): void | Promise<void> {
  let host = standalone.get(phases)
  if (!host) {
    host = new StepHost(phases)
    standalone.set(phases, host)
  }
  const result = host.once(step, 0, afterParts ?? false)
  if (result instanceof Promise) return result
}
