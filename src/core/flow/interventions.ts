// What a person, an agent or a walkthrough did to a running simulation: froze or moved a box, pressed a button, forced a
// variable. The sim worker notes each at the step it took effect (sim/runInputs.ts interventionNote) and ships the notes
// with the frames. The timeline marks them, and an event on the same box or part says it came after one, so nobody
// debugs a program over a jam made by hand. Like flow facts, these are facts and never problems.

import type { MachinePlcAction } from '../machinePlc'

export type InterventionType =
  | 'freezeBody' | 'holdBody' | 'moveBody' | 'grabBody' | 'releaseBody'
  | 'usePart' | 'dispense' | 'forceTag' | 'setForces' | 'writePlcVars' | 'controlMachinePlc'

export interface Intervention {
  /** sim time (s) of the step it took effect on */
  t: number
  type: InterventionType
  /** the scene part acted on: authored cargo, a button, a dispenser */
  part?: string
  /** the cargo frame id acted on (BoxFrame.ids), for a body grabbed by hand */
  body?: number
  /** freezeBody / holdBody: frozen or held (true) or let go (false) */
  on?: boolean
  /** forceTag: `name=value`; setForces / writePlcVars: the names, comma separated (empty: every force released) */
  detail?: string
  /** controlMachinePlc carries the controller name in detail. */
  machineAction?: MachinePlcAction
  /** a run of the same action on the same target folded into this one (a drag is many moves): the last one's time */
  until?: number
  count?: number
}

/** How many are kept. A run that holds more drops the oldest. */
export const MAX_INTERVENTIONS = 2000
/** Repeats closer than this, of one action on one target, are one intervention. */
const FOLD_S = 1

const sameTarget = (a: Intervention, b: Intervention) => a.type === b.type && a.part === b.part && a.body === b.body
  && a.on === b.on && a.detail === b.detail && a.machineAction === b.machineAction

/** What an event names that an intervention can have acted on. */
export interface InterventionSubject {
  t: number
  cargo?: number
  cargoPart?: string
  part?: string
}

export class InterventionLog {
  private list: Intervention[] = []
  private revision = 0
  private snapshot: readonly Intervention[] = []
  private snapshotRev = -1
  private readonly listeners = new Set<() => void>()

  accept(notes: readonly Intervention[]): void {
    if (!notes.length) return
    for (const n of notes) {
      const last = this.list[this.list.length - 1]
      if (last && sameTarget(last, n) && n.t - (last.until ?? last.t) <= FOLD_S) {
        last.until = n.t
        last.count = (last.count ?? 1) + 1
      } else this.list.push({ ...n })
    }
    if (this.list.length > MAX_INTERVENTIONS) this.list.splice(0, this.list.length - MAX_INTERVENTIONS)
    this.bump()
  }

  /** A new run starts with none. */
  clear(): void {
    if (!this.list.length) return
    this.list = []
    this.bump()
  }

  /** Drop what was done at or after `t`: the run went back to it. */
  forget(t: number): void {
    this.list = this.list.filter(n => n.t < t)
    for (const n of this.list) if (n.until !== undefined && n.until >= t) n.until = n.t
    this.bump()
  }

  /** Every intervention, oldest first: a stable array until the log changes. */
  all(): readonly Intervention[] {
    if (this.snapshotRev !== this.revision) {
      this.snapshot = this.list.slice()
      this.snapshotRev = this.revision
    }
    return this.snapshot
  }

  /** The latest intervention at or before the event's time on the box or part the event names, if any. */
  before(event: InterventionSubject): Intervention | undefined {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const n = this.list[i]!
      if (n.t > event.t) continue
      if (n.body !== undefined && n.body === event.cargo) return n
      if (n.part !== undefined && (n.part === event.cargoPart || n.part === event.part)) return n
    }
    return undefined
  }

  /** Monotonic change counter, for a React external-store subscription. */
  rev(): number {
    return this.revision
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private bump(): void {
    this.revision++
    for (const fn of this.listeners) fn()
  }
}
